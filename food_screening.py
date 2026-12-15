"""Screening board, planning queue/calendar and verdicts for baby food."""

from datetime import date, datetime, timedelta, timezone
import json
import sqlite3

from flask import Blueprint, current_app, jsonify, request

from food_library import (FAMILY_PRESETS, FoodLibraryError, FoodLibraryStore, normalize_meal_slots,
                          normalize_picker_groups, slot_for_time)


SYMPTOMS = ('口周红疹', '荨麻疹', '呕吐', '腹泻', '便秘', '湿疹加重', '其他')
BLOCK_MEALS = ('breakfast', 'lunch', 'snack', 'dinner')    # 排敏块餐次，与常规计划一致
NORMAL_MEALS = ('breakfast', 'lunch', 'snack', 'dinner')  # 常规计划餐次，可多选；当日覆盖另支持 none/default


def expand_normal_meal(value):
    """常规计划餐次展开为列表；兼容旧值 all/both（午晚两餐）与逗号分隔的多选。"""
    parts = [part for part in str(value or '').split(',') if part]
    if 'all' in parts or 'both' in parts:
        parts = ['lunch', 'dinner']
    return [part for part in parts if part in NORMAL_MEALS] or ['lunch']


def canonical_meal(value):
    """对外输出的规范餐次：单餐原样、午+晚 合并为 both、其余逗号连接。"""
    parts = expand_normal_meal(value)
    if parts == ['lunch', 'dinner']:
        return 'both'
    return ','.join(parts)


def parse_portions(value):
    """规划份数：None/缺省=不指定；数值=各餐统一；字典=按餐独立（键限四餐，值 0.5~4 或 null）。
    存储侧统一值存 REAL、按餐映射存 JSON 文本（SQLite 动态类型容忍）。"""
    if value is None:
        return None
    if isinstance(value, dict):
        cleaned = {}
        for key, item in value.items():
            if key not in NORMAL_MEALS:
                raise FoodLibraryError('按餐份数的键只能是四餐')
            cleaned[key] = None if item is None else parse_portions(item)
        values = set(cleaned.values())
        if len(values) == 1:
            return next(iter(values))
        return json.dumps(cleaned, ensure_ascii=False)
    if type(value) not in (int, float) or not 0.5 <= value <= 30:
        raise FoodLibraryError('份数/克数只能是 0.5 到 30')
    return round(float(value), 1)


def stored_portions(value):
    """读取侧：DB 里按餐映射存的是 JSON 文本，输出前还原成字典。"""
    if isinstance(value, str) and value.startswith('{'):
        try:
            return json.loads(value)
        except (ValueError, TypeError):
            return None
    return value


def parse_meal_selection(value):
    """餐次多选解析（常规计划/当日覆盖共用）：数组或逗号串，all/both=午+晚；返回按固定顺序去重的存储值。"""
    if isinstance(value, str):
        value = [value]
    if not isinstance(value, list) or not value:
        raise FoodLibraryError('请至少选择一个餐次')
    meals = []
    for item in value:
        if item in ('all', 'both'):
            meals.extend(['lunch', 'dinner'])
        elif item in NORMAL_MEALS:
            meals.append(item)
        else:
            raise FoodLibraryError('餐次只能是早餐、午餐、下午茶或晚餐')
    return ','.join(meal for meal in NORMAL_MEALS if meal in meals)

CN_TZ = timezone(timedelta(hours=8))


def today_cn():
    return datetime.now(CN_TZ).date()


def parse_date(value, label='日期', allow_future=False):
    try:
        parsed = date.fromisoformat(value) if isinstance(value, str) else None
    except ValueError:
        parsed = None
    if parsed is None or parsed.isoformat() != value:
        raise FoodLibraryError(f'请选择有效{label}')
    if not allow_future and parsed > today_cn():
        raise FoodLibraryError(f'{label}不能晚于今天')
    return parsed


def add_days(parsed, count):
    return (parsed + timedelta(days=count)).isoformat()


def family_passed_foods(connection):
    """同科已有排敏通过的食物编号：所在科属（foods.family）里有食物最新一轮为正常。

    同科致敏原相近，这科通过一种之后，同科其他食物不必单独排敏：可以直接记，也可以和其他新食物同期排敏。
    通过的范围按食物本身高不高致敏区分（所在品类标了高致敏的算高致敏）：普通食物，同科有任何一种通过即可；
    高致敏食物，要同科有高致敏的食物通过才算——低致敏的通过不能替它背书（四季豆通过，不代表花生酱、豆腐也没问题）。
    只认科属；没归科的（肉、蛋、鱼、奶等）同品类差异大（如鱼和虾），不在此列。"""
    foods = connection.execute('''
        SELECT f.id AS food_id, f.family AS family, COALESCE(c.is_high_allergen, 0) AS high_allergen, EXISTS (
            SELECT 1 FROM food_rounds r WHERE r.food_id = f.id AND r.status = 'normal'
              AND r.id = (SELECT MAX(id) FROM food_rounds r2 WHERE r2.food_id = f.id)) AS passed
        FROM foods f LEFT JOIN categories c ON c.id = f.category_id
        WHERE f.family IS NOT NULL AND f.family != ''
    ''').fetchall()
    passed_families = {row['family'] for row in foods if row['passed']}
    high_passed_families = {row['family'] for row in foods if row['passed'] and row['high_allergen']}
    return {row['food_id'] for row in foods
            if row['family'] in (high_passed_families if row['high_allergen'] else passed_families)}


def half_new_foods(connection):
    """按并行排敏对待的食物：同科已有通过排敏的（family_passed）里，家长没有选「严苛排敏」的那部分。

    按纯新严苛排还是并行排敏由家长决定，系统不替它拍板：排敏方式按食物记（foods.strict_screening），
    选了严苛的同科已通过食物在排期链、冲突、每日名额、记录提醒上都按纯新对待，并行的就是原来的半新规则。"""
    return family_passed_foods(connection) - {
        row['id'] for row in connection.execute('SELECT id FROM foods WHERE strict_screening = 1')
    }


def parse_strict(data):
    """请求里的排敏方式：可选的布尔 strict；缺省 None 表示不改这种食物记着的方式。"""
    strict = data.get('strict')
    if strict is not None and type(strict) is not bool:
        raise FoodLibraryError('排敏方式只能是严苛或并行')
    return strict


class FoodScreeningStore(FoodLibraryStore):
    """Reads and writes screening rounds, reactions, plans and the queue."""

    # ---------- settings ----------

    def get_int_setting(self, connection, key, default, low, high):
        row = connection.execute('SELECT value FROM food_settings WHERE key = ?', (key,)).fetchone()
        if row is None:
            return default
        try:
            value = int(json.loads(row['value']))
        except (TypeError, ValueError):
            return default
        return value if low <= value <= high else default

    def settings(self):
        with self.connect() as connection:
            return {
                'observe_days_default': self.get_int_setting(connection, 'observe_days_default', 3, 1, 7),
                'meal_slots': self.get_meal_slots(connection),
                'picker_groups': self.get_picker_groups(connection),
            }

    def save_settings(self, data):
        updates = {}
        if 'observe_days_default' in data:
            value = data['observe_days_default']
            if type(value) is not int or not 1 <= value <= 7:
                raise FoodLibraryError('默认观察天数只能是 1 到 7 天')
            updates['observe_days_default'] = value
        if 'meal_slots' in data:
            updates['meal_slots'] = normalize_meal_slots(data['meal_slots'])
        if 'picker_groups' in data:
            updates['picker_groups'] = normalize_picker_groups(data['picker_groups'])
        if not updates:
            raise FoodLibraryError('没有可保存的设置')
        with self.connect() as connection:
            if 'picker_groups' in updates:
                # 食物可能在别的设备上被删了：配置里已不在库里的编号直接丢弃
                known = {row['id'] for row in connection.execute('SELECT id FROM foods')}
                for group in updates['picker_groups']:
                    group['food_ids'] = [value for value in group['food_ids'] if value in known]
            for key, value in updates.items():
                connection.execute(
                    'INSERT INTO food_settings (key, value) VALUES (?, ?) '
                    'ON CONFLICT(key) DO UPDATE SET value = excluded.value',
                    (key, json.dumps(value, ensure_ascii=False)),
                )
        return dict(updates)

    # ---------- shared reads ----------

    def latest_round_map(self, connection):
        rounds = {}
        for row in connection.execute('SELECT * FROM food_rounds ORDER BY id'):
            rounds[row['food_id']] = dict(row)
        return rounds

    def round_eaten_dates(self, connection, round_id):
        return {row['date'] for row in connection.execute(
            'SELECT DISTINCT date FROM food_entries WHERE round_id = ?', (round_id,)
        )}

    def round_reactions(self, connection, round_id):
        result = []
        for row in connection.execute(
            'SELECT * FROM food_reactions WHERE round_id = ? ORDER BY date, id', (round_id,)
        ):
            item = dict(row)
            try:
                item['symptoms'] = json.loads(item['symptoms'])
            except (TypeError, ValueError):
                item['symptoms'] = []
            result.append(item)
        return result

    def food_rows(self, connection):
        foods = [dict(row) for row in connection.execute('''
            SELECT foods.*, categories.name AS category_name, categories.emoji AS category_emoji,
                   categories.is_high_allergen
            FROM foods LEFT JOIN categories ON categories.id = foods.category_id ORDER BY foods.id
        ''')]
        return foods

    def food_status(self, food, latest):
        if latest is None:
            return 'untouched'
        return {'active': 'screening', 'normal': 'normal', 'allergic': 'allergic'}[latest['status']]

    # ---------- board ----------

    def board(self):
        with self.connect() as connection:
            foods = self.food_rows(connection)
            rounds = self.latest_round_map(connection)
            all_rounds = {}
            for row in connection.execute('SELECT * FROM food_rounds ORDER BY id'):
                all_rounds.setdefault(row['food_id'], []).append(dict(row))
            family_passed = family_passed_foods(connection)
            for food in foods:
                latest = rounds.get(food['id'])
                food['status'] = self.food_status(food, latest)
                food['is_high_allergen'] = bool(food['is_high_allergen'])
                food['is_constipating'] = bool(food['is_constipating'])
                food['family_passed'] = food['id'] in family_passed
                # 家长选的排敏方式（只对同科已通过的食物有意义）：true=严苛排敏，按纯新对待
                food['strict_screening'] = bool(food['strict_screening'])
                food['in_queue'] = connection.execute(
                    'SELECT 1 FROM food_queue WHERE food_id = ? LIMIT 1', (food['id'],)
                ).fetchone() is not None
                food['rounds'] = []
                for item in all_rounds.get(food['id'], []):
                    food['rounds'].append({
                        'id': item['id'], 'start_date': item['start_date'],
                        'observe_days': item['observe_days'], 'status': item['status'],
                        'eaten_days': len(self.round_eaten_dates(connection, item['id'])),
                        'reactions': self.round_reactions(connection, item['id']),
                    })
                if latest is not None:
                    eaten = self.round_eaten_dates(connection, latest['id'])
                    food['start_date'] = latest['start_date']
                    food['observe_days'] = latest['observe_days']
                    food['eaten_days'] = len(eaten)
                    food['eaten_today'] = today_cn().isoformat() in eaten
                    food['reactions'] = food['rounds'][-1]['reactions']
            return {'foods': foods, 'settings': self.settings_in(connection), 'today': today_cn().isoformat()}

    def settings_in(self, connection):
        return {'observe_days_default': self.get_int_setting(connection, 'observe_days_default', 3, 1, 7)}

    # ---------- reactions & verdicts ----------

    def add_reaction(self, data):
        food_id = data.get('food_id')
        if type(food_id) is not int:
            raise FoodLibraryError('请选择有效食物')
        reaction_date = parse_date(data.get('date') or today_cn().isoformat(), '反应日期')
        symptoms = data.get('symptoms')
        if not isinstance(symptoms, list) or not symptoms or len(symptoms) > len(SYMPTOMS):
            raise FoodLibraryError('请至少选择一项症状')
        if any(item not in SYMPTOMS for item in symptoms):
            raise FoodLibraryError('包含无效的症状选项')
        note = data.get('note', '')
        if not isinstance(note, str) or len(note) > 500:
            raise FoodLibraryError('备注最多 500 个字符')
        with self.connect() as connection:
            if connection.execute('SELECT 1 FROM foods WHERE id = ?', (food_id,)).fetchone() is None:
                raise FoodLibraryError('该食物已不存在，请刷新后重试', 404)
            latest = connection.execute(
                'SELECT * FROM food_rounds WHERE food_id = ? ORDER BY id DESC LIMIT 1', (food_id,)
            ).fetchone()
            if latest is None:
                raise FoodLibraryError('该食物还没有排敏轮次，请先记录进食')
            connection.execute(
                'INSERT INTO food_reactions (round_id, date, symptoms, note, created_at) VALUES (?, ?, ?, ?, ?)',
                (latest['id'], reaction_date.isoformat(), json.dumps(symptoms, ensure_ascii=False), note.strip(),
                 datetime.now(CN_TZ).isoformat()),
            )
            return {'food_id': food_id}

    def verdict(self, data):
        food_id = data.get('food_id')
        if type(food_id) is not int:
            raise FoodLibraryError('请选择有效食物')
        action = data.get('action')
        if action not in ('normal', 'allergic', 'retry'):
            raise FoodLibraryError('请选择有效的判定操作')
        symptoms = data.get('symptoms') or []
        note = data.get('note', '')
        pause_days = data.get('pause_days')
        if action == 'allergic':
            if not isinstance(symptoms, list) or not symptoms:
                raise FoodLibraryError('标记过敏请至少选择一项症状')
            if any(item not in SYMPTOMS for item in symptoms):
                raise FoodLibraryError('包含无效的症状选项')
            if pause_days is not None and (type(pause_days) is not int or not 0 <= pause_days <= 14):
                raise FoodLibraryError('顺延天数只能是 0 到 14 天')
        if not isinstance(note, str) or len(note) > 500:
            raise FoodLibraryError('备注最多 500 个字符')
        today = today_cn()
        now = datetime.now(CN_TZ).isoformat()
        with self.connect() as connection:
            if connection.execute('SELECT 1 FROM foods WHERE id = ?', (food_id,)).fetchone() is None:
                raise FoodLibraryError('该食物已不存在，请刷新后重试', 404)
            latest = connection.execute(
                'SELECT * FROM food_rounds WHERE food_id = ? ORDER BY id DESC LIMIT 1', (food_id,)
            ).fetchone()
            if latest is None:
                raise FoodLibraryError('该食物还没有排敏轮次，无法判定')
            if action == 'normal':
                if latest['status'] not in ('active', 'allergic'):
                    raise FoodLibraryError('只有排敏中或过敏的食物可以标记正常', 409)
                connection.execute("UPDATE food_rounds SET status = 'normal' WHERE id = ?", (latest['id'],))
            elif action == 'allergic':
                if latest['status'] == 'allergic':
                    raise FoodLibraryError('该食物已是过敏状态', 409)
                connection.execute(
                    'INSERT INTO food_reactions (round_id, date, symptoms, note, created_at) VALUES (?, ?, ?, ?, ?)',
                    (latest['id'], today.isoformat(), json.dumps(symptoms, ensure_ascii=False), note.strip(), now),
                )
                connection.execute("UPDATE food_rounds SET status = 'allergic' WHERE id = ?", (latest['id'],))
                if pause_days:
                    # 先清掉它的排期再重排：否则这块会被当成还在的排敏一起排、占住一段日期，事后删掉留下空档
                    connection.execute(
                        "DELETE FROM food_plan_blocks WHERE food_id = ? AND status = 'scheduled'", (food_id,))
                    start = add_days(today, 1)
                    connection.execute(
                        'INSERT INTO food_pauses (start_date, end_date, reason, source, created_at) VALUES (?, ?, ?, ?, ?)',
                        (start, add_days(today, pause_days), '等过敏反应消退（自动生成）', 'allergy', now),
                    )
                    self.repack(connection)
            else:
                if latest['status'] not in ('allergic', 'normal'):
                    raise FoodLibraryError('只有过敏或已正常的食物可以重新尝试', 409)
                days = latest['observe_days'] if latest['observe_days'] else 3
                connection.execute(
                    "INSERT INTO food_rounds (food_id, start_date, observe_days, status, created_at) VALUES (?, ?, ?, 'active', ?)",
                    (food_id, today.isoformat(), days, now),
                )
            connection.execute("DELETE FROM food_plan_blocks WHERE food_id = ? AND status = 'scheduled'", (food_id,))
            connection.execute('DELETE FROM food_queue WHERE food_id = ?', (food_id,))
            return {'food_id': food_id, 'action': action}

    # ---------- queue ----------

    def queue(self):
        with self.connect() as connection:
            return {'queue': self.queue_in(connection), 'settings': self.settings_in(connection)}

    def queue_in(self, connection):
        default_days = self.get_int_setting(connection, 'observe_days_default', 3, 1, 7)
        rounds = self.latest_round_map(connection)
        items = []
        for row in connection.execute('''
            SELECT food_queue.*, foods.name AS food_name, foods.family,
                   categories.name AS category_name,
                   categories.emoji AS category_emoji, categories.is_high_allergen
            FROM food_queue JOIN foods ON foods.id = food_queue.food_id
            LEFT JOIN categories ON categories.id = foods.category_id
            ORDER BY food_queue.sort_order, food_queue.id
        '''):
            item = dict(row)
            item['is_high_allergen'] = bool(item['is_high_allergen'])
            item['observe_days'] = item['observe_days'] or default_days
            item['status'] = self.food_status(item, rounds.get(item['food_id']))
            items.append(item)
        return items

    def queue_add(self, data):
        food_id = data.get('food_id')
        if type(food_id) is not int:
            raise FoodLibraryError('请选择有效食物')
        days = data.get('observe_days')
        if days is not None and (type(days) is not int or not 1 <= days <= 14):
            raise FoodLibraryError('观察天数只能是 1 到 14 天')
        with self.connect() as connection:
            if connection.execute('SELECT 1 FROM foods WHERE id = ?', (food_id,)).fetchone() is None:
                raise FoodLibraryError('该食物已不存在，请刷新后重试', 404)
            latest = connection.execute(
                'SELECT * FROM food_rounds WHERE food_id = ? ORDER BY id DESC LIMIT 1', (food_id,)
            ).fetchone()
            if latest is not None:
                raise FoodLibraryError('只有未排敏的食物才能加入队列', 409)
            if connection.execute('SELECT 1 FROM food_queue WHERE food_id = ?', (food_id,)).fetchone():
                raise FoodLibraryError('该食物已在队列中', 409)
            cursor = connection.execute(
                'INSERT INTO food_queue (food_id, sort_order, observe_days, created_at) VALUES (?, ?, ?, ?)',
                (food_id, (connection.execute('SELECT COALESCE(MAX(sort_order), -1) + 1 FROM food_queue').fetchone()[0]),
                 days, datetime.now(CN_TZ).isoformat()),
            )
            return cursor.lastrowid

    def queue_change(self, identifier, data):
        with self.connect() as connection:
            row = connection.execute('SELECT * FROM food_queue WHERE id = ?', (identifier,)).fetchone()
            if row is None:
                raise FoodLibraryError('队列项已不存在，请刷新后重试', 404)
            if 'observe_days' in data:
                days = data.get('observe_days')
                if type(days) is not int or not 1 <= days <= 14:
                    raise FoodLibraryError('观察天数只能是 1 到 14 天')
                connection.execute('UPDATE food_queue SET observe_days = ? WHERE id = ?', (days, identifier))
            direction = data.get('move')
            if direction in ('up', 'down'):
                order = [item['id'] for item in connection.execute(
                    'SELECT id FROM food_queue ORDER BY sort_order, id'
                )]
                index = order.index(identifier)
                target = index - 1 if direction == 'up' else index + 1
                if 0 <= target < len(order):
                    order[index], order[target] = order[target], order[index]
                    connection.executemany(
                        'UPDATE food_queue SET sort_order = ? WHERE id = ?',
                        [(position, item) for position, item in enumerate(order)],
                    )
            return identifier

    def queue_remove(self, identifier):
        with self.connect() as connection:
            if connection.execute('SELECT 1 FROM food_queue WHERE id = ?', (identifier,)).fetchone() is None:
                raise FoodLibraryError('队列项已不存在，请刷新后重试', 404)
            connection.execute('DELETE FROM food_queue WHERE id = ?', (identifier,))

    def queue_reorder(self, ids):
        if not isinstance(ids, list) or not ids or len(ids) > 100:
            raise FoodLibraryError('请提交有效的队列顺序')
        if any(type(item) is not int for item in ids) or len(set(ids)) != len(ids):
            raise FoodLibraryError('队列顺序包含无效项')
        with self.connect() as connection:
            existing = {row['id'] for row in connection.execute('SELECT id FROM food_queue')}
            if set(ids) != existing:
                raise FoodLibraryError('队列已变化，请刷新后重试', 409)
            connection.executemany(
                'UPDATE food_queue SET sort_order = ? WHERE id = ?',
                [(position, item) for position, item in enumerate(ids)],
            )

    # ---------- schedule ----------

    def block_intervals_in(self, connection, include_rounds=True):
        intervals = []
        for row in connection.execute("SELECT * FROM food_plan_blocks WHERE status = 'scheduled'"):
            intervals.append({
                'kind': 'block', 'id': row['id'], 'food_id': row['food_id'],
                'start': row['start_date'], 'end': add_days(date.fromisoformat(row['start_date']), row['days'] - 1),
                'days': row['days'],
            })
        if include_rounds:
            rounds = self.latest_round_map(connection)
            for food_id, item in rounds.items():
                if item['status'] == 'active':
                    intervals.append({
                        'kind': 'round', 'food_id': food_id, 'id': item['id'],
                        'start': item['start_date'],
                        'end': add_days(date.fromisoformat(item['start_date']), item['observe_days'] - 1),
                        'days': item['observe_days'],
                    })
        return intervals

    def first_eaten_counts(self, connection, half_new, skip_block_ids=()):
        """每个起始日第一次吃的新食物种数：{日期: [严苛, 并行]}。严苛的是纯新加上选了「严苛排敏」的同科已通过食物
        （half_new 是按并行对待的食物集合）；数的是排期块 + 进行中的观察，按食物去重
        （同一食物的排期块和观察可能同一天开始）；skip_block_ids 里的排期块不计入。"""
        counts, seen = {}, set()
        for row in connection.execute('''
            SELECT p.id AS block_id, p.start_date AS start_date, p.food_id AS food_id
            FROM food_plan_blocks p WHERE p.status = 'scheduled'
            UNION ALL
            SELECT NULL, r.start_date, r.food_id FROM food_rounds r WHERE r.status = 'active'
        '''):
            if row['block_id'] in skip_block_ids:
                continue
            key = (row['start_date'], row['food_id'])
            if key in seen:
                continue
            seen.add(key)
            counts.setdefault(row['start_date'], [0, 0])[row['food_id'] in half_new] += 1
        return counts

    @staticmethod
    def starter_room(counts, day):
        """这一天还能不能再安排一种新食材第一次吃：同一天第一次吃的新食物最多两种（严苛的最多一种，
        严苛之间的重叠另由冲突把关）。counts 是 first_eaten_counts 的结果，day 是日期或 ISO 字符串。"""
        pure, half = counts.get(day.isoformat() if isinstance(day, date) else day, (0, 0))
        return max(0, 2 - pure - half)

    def half_full_dates(self, connection):
        """已经有两种按并行排敏的食材第一次吃的日期（ISO 字符串集合）。严苛排期挪动时不落到这些天上——
        同一天第一次吃的新食物最多两种；并行食材自己的落位由 settle_riders 按名额把关。"""
        half_new = half_new_foods(connection)
        return {day for day, (pure, half) in self.first_eaten_counts(connection, half_new).items() if half >= 2}

    def conflicts_in(self, connection):
        intervals = self.block_intervals_in(connection)
        names = {row['id']: row['name'] for row in connection.execute('SELECT id, name FROM foods')}
        # 按并行排敏的食物（同科已通过、家长没选严苛）可与其他新食物同期排敏：它的观察窗与谁重叠都不算冲突
        half_new = half_new_foods(connection)
        daily = self.first_eaten_counts(connection, half_new)
        conflicts = []
        for i in range(len(intervals)):
            for j in range(i + 1, len(intervals)):
                first, second = intervals[i], intervals[j]
                if first['food_id'] == second['food_id']:
                    continue
                first_half, second_half = first['food_id'] in half_new, second['food_id'] in half_new
                if first_half and second_half:
                    # 同一天第一次吃的新食物最多两种：超了的那天，把同天按并行排敏的两两报出来（严苛之间的重叠另报）
                    if first['start'] == second['start'] and sum(daily.get(first['start'], (0, 0))) >= 3:
                        conflicts.append({
                            'foods': [names.get(first['food_id']), names.get(second['food_id'])],
                            'first': {'start': first['start'], 'end': first['end']},
                            'second': {'start': second['start'], 'end': second['end']},
                            'reason': 'same_start',
                        })
                    continue
                if first_half or second_half:
                    continue    # 严苛 + 并行可以同期
                if first['start'] <= second['end'] and second['start'] <= first['end']:
                    conflicts.append({
                        'foods': [names.get(first['food_id']), names.get(second['food_id'])],
                        'first': {'start': first['start'], 'end': first['end']},
                        'second': {'start': second['start'], 'end': second['end']},
                    })
        return conflicts

    def schedule(self):
        with self.connect() as connection:
            return self.schedule_in(connection)

    def merge_normal_plans(self, connection):
        """同食物相邻或重叠且餐次、份数相同的常规计划合并成一条：展示/删除/编辑天然一体。
        餐次或份数不同的相邻段保持独立，避免合并后静默丢弃新段设置。幂等，可重复调用。"""
        def meal_key(value):
            return ','.join(expand_normal_meal(value))

        def portions_key(value):
            return '' if value is None else f'{value:g}'

        by_food = {}
        for row in connection.execute('SELECT * FROM food_normal_plans ORDER BY food_id, start_date, id'):
            by_food.setdefault(row['food_id'], []).append(dict(row))
        for plans in by_food.values():
            runs = []
            for plan in plans:
                start = date.fromisoformat(plan['start_date'])
                end = start + timedelta(days=plan['days'] - 1)
                if (runs and start <= runs[-1]['end'] + timedelta(days=1)
                        and meal_key(runs[-1]['keep']['meal']) == meal_key(plan['meal'])
                        and portions_key(runs[-1]['keep']['portions']) == portions_key(plan['portions'])):
                    run = runs[-1]
                    run['end'] = max(run['end'], end)
                    run['ids'].append(plan['id'])
                else:
                    runs.append({'start': start, 'end': end, 'ids': [plan['id']], 'keep': plan})
            for run in runs:
                days = (run['end'] - run['start']).days + 1
                keep_id = min(run['ids'])
                if run['keep']['id'] == keep_id and run['keep']['days'] == days:
                    # 保留的记录已是合并结果，只需清掉其余记录
                    for plan_id in run['ids']:
                        if plan_id != keep_id:
                            connection.execute('DELETE FROM food_normal_plans WHERE id = ?', (plan_id,))
                else:
                    connection.execute(
                        'UPDATE food_normal_plans SET start_date = ?, days = ? WHERE id = ?',
                        (run['start'].isoformat(), days, keep_id),
                    )
                    for plan_id in run['ids']:
                        if plan_id != keep_id:
                            connection.execute('DELETE FROM food_normal_plans WHERE id = ?', (plan_id,))

    def schedule_in(self, connection):
        self.merge_normal_plans(connection)
        today = today_cn().isoformat()
        rounds = self.latest_round_map(connection)
        status_by_food = {food_id: self.food_status(None, item) for food_id, item in rounds.items()}
        passed = family_passed_foods(connection)
        half_new = half_new_foods(connection)
        blocks = []
        for row in connection.execute('SELECT * FROM food_plan_blocks ORDER BY start_date, id'):
            block = dict(row)
            block['food_status'] = status_by_food.get(block['food_id'], 'untouched')
            # 排敏方式：family_passed 是「同科已通过」这个事实；strict 是实际按不按严苛排
            # （纯新，或家长选了「严苛排敏」的同科已通过食物）。排期页据此标后缀、在「改」里预选
            block['family_passed'] = block['food_id'] in passed
            block['strict'] = block['food_id'] not in half_new
            if block['status'] == 'scheduled' and block['food_status'] == 'screening':
                block['live'] = True
            elif block['status'] == 'scheduled' and block['food_status'] != 'untouched':
                block['stale'] = True
            blocks.append(block)
        pauses = [dict(row) for row in connection.execute('SELECT * FROM food_pauses ORDER BY start_date, id')]
        rounds = [dict(row) for row in connection.execute(
            'SELECT r.id, r.food_id, r.start_date, r.observe_days, f.name AS food_name '
            'FROM food_rounds r JOIN foods f ON f.id = r.food_id '
            "WHERE r.status = 'active' ORDER BY r.start_date, r.id"
        )]
        for item in rounds:
            item['end_date'] = add_days(date.fromisoformat(item['start_date']), item['observe_days'] - 1)
            item['meal'] = self.block_meal_in(connection, item['food_id'], today)
        # 已完成的排敏轮次（通过/过敏）作为历史展示在排期页，不再凭空消失。
        # 没记过进食就判了正常的轮次（「已耐受，直接记正常」、同科已通过的直接记）并没有真的观察过：
        # 只在记的那天标一下（direct），不按观察天数画成一段「排敏已通过」
        history = []
        for row in connection.execute('''
            SELECT r.id, r.food_id, r.start_date, r.observe_days, r.status, f.name AS food_name,
                   NOT EXISTS (SELECT 1 FROM food_entries e WHERE e.round_id = r.id) AS no_intake
            FROM food_rounds r JOIN foods f ON f.id = r.food_id
            WHERE r.status != 'active' ORDER BY r.start_date, r.id
        '''):
            item = dict(row)
            item['direct'] = bool(item.pop('no_intake')) and item['status'] == 'normal'
            if item['direct']:
                item['observe_days'] = 1
            item['end_date'] = add_days(date.fromisoformat(item['start_date']), item['observe_days'] - 1)
            history.append(item)
        normals = []
        for row in connection.execute('SELECT * FROM food_normal_plans ORDER BY start_date, id'):
            item = dict(row)
            item['food_status'] = status_by_food.get(item['food_id'], 'untouched')
            normals.append(item)
        return {
            'today': today,
            'blocks': blocks, 'pauses': pauses, 'normals': normals, 'rounds': rounds,
            'history': history,
            'queue': self.queue_in(connection),
            'conflicts': self.conflicts_in(connection),
            'foods': {str(row['id']): row['name'] for row in connection.execute('SELECT id, name FROM foods')},
            'normal_foods': [
                {'id': row['id'], 'name': row['name']}
                for row in connection.execute('''
                    SELECT foods.id, foods.name FROM foods
                    WHERE foods.id NOT IN (SELECT food_id FROM food_rounds WHERE status IN ('active', 'allergic'))
                    AND foods.id IN (SELECT food_id FROM food_rounds WHERE status = 'normal')
                    ORDER BY foods.name
                ''')
            ],
            'settings': self.settings_in(connection),
            # 临时餐次调整：{日期: {食物id: 餐次}}，供排期页当天详情展示与修改；份数为平行映射
            'overrides': self.all_overrides_in(connection),
            'override_portions': self.all_override_portions_in(connection),
            # 克模式食物：谷薯类且当前没有备餐批次（计划值单位=克）
            'gram_foods': [row['id'] for row in connection.execute('''
                SELECT f.id FROM foods f
                JOIN categories c ON c.id = f.category_id
                WHERE c.name = '谷薯类'
                  AND f.id NOT IN (SELECT food_id FROM food_prep_batches WHERE portions_left > 0)
            ''')],
        }

    def all_overrides_in(self, connection):
        overrides = {}
        for row in connection.execute('SELECT date, food_id, meal FROM food_menu_overrides'):
            overrides.setdefault(row['date'], {})[str(row['food_id'])] = row['meal']
        return overrides

    def all_override_portions_in(self, connection):
        portions = {}
        for row in connection.execute(
                'SELECT date, food_id, portions FROM food_menu_overrides WHERE portions IS NOT NULL'):
            portions.setdefault(row['date'], {})[str(row['food_id'])] = stored_portions(row['portions'])
        return portions

    def pack_start(self, connection):
        latest_end = today_cn().isoformat()
        for interval in self.block_intervals_in(connection):
            if interval['end'] > latest_end:
                latest_end = interval['end']
        for row in connection.execute('SELECT end_date FROM food_pauses'):
            if row['end_date'] > latest_end:
                latest_end = row['end_date']
        return add_days(date.fromisoformat(latest_end), 1)

    def auto_schedule(self):
        with self.connect() as connection:
            queue = [dict(row) for row in connection.execute(
                'SELECT * FROM food_queue ORDER BY sort_order, id'
            )]
            if not queue:
                return self.schedule_in(connection)
            default_days = self.get_int_setting(connection, 'observe_days_default', 3, 1, 7)
            rounds = self.latest_round_map(connection)
            cursor_date = date.fromisoformat(self.pack_start(connection))
            now = datetime.now(CN_TZ).isoformat()
            for item in queue:
                if rounds.get(item['food_id']) is not None:
                    continue
                days = item['observe_days'] or default_days
                connection.execute(
                    "INSERT INTO food_plan_blocks (food_id, start_date, days, pinned, status, created_at, updated_at) "
                    "VALUES (?, ?, ?, 0, 'scheduled', ?, ?)",
                    (item['food_id'], cursor_date.isoformat(), days, now, now),
                )
                cursor_date = cursor_date + timedelta(days=days)
                connection.execute('DELETE FROM food_queue WHERE id = ?', (item['id'],))
            return self.schedule_in(connection)

    def active_food_ids(self, connection):
        return {row['food_id'] for row in connection.execute(
            "SELECT DISTINCT food_id FROM food_rounds WHERE status = 'active'")}

    def fixed_block_intervals(self, connection):
        """排敏进行中的排期不可移动，其日期段是其他排期避让的障碍。"""
        active_foods = self.active_food_ids(connection)
        intervals = []
        for row in connection.execute(
                "SELECT food_id, start_date, days FROM food_plan_blocks WHERE status = 'scheduled'"):
            if row['food_id'] not in active_foods:
                continue
            start = date.fromisoformat(row['start_date'])
            intervals.append((start, start + timedelta(days=row['days'] - 1)))
        return intervals

    def active_round_intervals(self, connection):
        """进行中的观察窗口期（不可移动）。"""
        return [(date.fromisoformat(row['start_date']),
                 date.fromisoformat(row['start_date']) + timedelta(days=row['observe_days'] - 1))
                for row in connection.execute(
                    "SELECT start_date, observe_days FROM food_rounds WHERE status = 'active'")]

    def riding_blocks(self, connection, blocks, fixed=()):
        """按并行排敏的食物（同科已通过、家长没选严苛）可与其他新食物同期排敏：它的排期块不占排期链
        （别的块不必排在它后面），排期挪动时跟着与它观察窗重叠的块走，保持并排。blocks 是参与重排的块
        （按起始日排序），fixed 是不可移动的区间（进行中的观察）。返回 {块id: (锚点, 起始日相对锚点的偏移天数)}，
        锚点为 ('block', 块id) 或 ('fixed', 起始日)；周围没有可跟随的块时不在此列，照常当链上普通一环。"""
        half_new = half_new_foods(connection)
        anchors = [(start, end, ('fixed', start.isoformat())) for start, end in fixed]
        anchors += [(date.fromisoformat(block['start_date']),
                     date.fromisoformat(block['start_date']) + timedelta(days=block['days'] - 1),
                     ('block', block['id']))
                    for block in blocks if block['food_id'] not in half_new]
        riding = {}
        for block in blocks:
            if block['food_id'] not in half_new:
                continue
            start = date.fromisoformat(block['start_date'])
            end = start + timedelta(days=block['days'] - 1)
            hits = [anchor for anchor in anchors if anchor[0] <= end and start <= anchor[1]]
            if hits:
                # 跟起始日不晚于自己的块里最靠后的那个；都比自己晚（它是先排进去的）就跟最早的
                before = [anchor for anchor in hits if anchor[0] <= start]
                picked = (max(before, key=lambda anchor: (anchor[0], anchor[2])) if before
                          else min(hits, key=lambda anchor: (anchor[0], anchor[2])))
                riding[block['id']] = (picked[2], (start - picked[0]).days)
            # 跟随的块也是后面错开排的同科块的锚点；没有可跟随的块则留在链上
            anchors.append((start, end, ('block', block['id'])))
        return riding

    def settle_riders(self, connection, blocks, riding, starts, pauses, now, companions,
                      earliest=None, latest=None, stagger_all=False):
        """把跟随的块落到锚点旁边：起始日 = 锚点的新起始日 + 原偏移，途中绕开暂停段。
        earliest/latest 是每块起始日的下/上限（函数，返回 date 或 None）：只能往后挪的把「原起始日」当下限，
        只往前补位的把「原起始日」当上限（超了就原地不动）。starts：各锚点的新起始日，键同 riding 的锚点。
        跟随的都是按并行排敏的食材，落位时遵守「同一天第一次吃的新食物最多两种」：这一天名额满了就再往后让一天。
        原本就超员的（这一天已经挤了三种）不动，那是家长的选择，由冲突提示去报——
        一键重排（stagger_all）例外，它负责把排期恢复规整，这种也错开。"""
        half_new = half_new_foods(connection)
        # 每个起始日已经有几种新食物（严苛 / 并行）第一次吃：数所有不参与本次落位的新食物——不参与的就是没动的，
        # 链上占位的、刚插入的都已在库里）
        daily = self.first_eaten_counts(connection, half_new, skip_block_ids=set(riding))

        def full(day):
            # 这一天第一次吃的新食物已经两种，不能再多
            return self.starter_room(daily, day) == 0

        def occupy(day):
            daily.setdefault(day.isoformat(), [0, 0])[1] += 1

        def place(block, candidate):
            low = earliest(block) if earliest else None
            if low is not None and candidate < low:
                candidate = low
            while True:
                end = candidate + timedelta(days=block['days'] - 1)
                hit = [pause_end for pause_start, pause_end in pauses
                       if candidate <= pause_end and end >= pause_start]
                if not hit:
                    return candidate
                candidate = max(hit) + timedelta(days=1)

        def capped(block, start):
            high = latest(block) if latest else None
            if high is not None and start > high:
                return date.fromisoformat(block['start_date'])    # 往后让不出位置就不动
            return start

        riders = [block for block in blocks if block['id'] in riding]
        # 先看一遍各跟随块不避让时会落在哪：原地不动的先占住名额，要挪动的才让路
        # （否则挪动的可能正好挤进一个没挪的所在的那天）。一键重排没有「不动」一说，超员的都要错开
        provisional = {}
        for block in riders:
            anchor, offset = riding[block['id']]
            anchor_start = provisional.get(anchor[1]) if anchor[0] == 'block' and anchor[1] in provisional \
                else starts[anchor]
            start = capped(block, place(block, anchor_start + timedelta(days=offset)))
            provisional[block['id']] = start
            if not stagger_all and start == date.fromisoformat(block['start_date']):
                occupy(start)
        for block in riders:
            anchor, offset = riding[block['id']]
            original = date.fromisoformat(block['start_date'])
            start = capped(block, place(block, starts[anchor] + timedelta(days=offset)))
            if (stagger_all or start != original) and full(start):
                start = capped(block, place(block, start + timedelta(days=1)))
                while full(start):
                    start = capped(block, place(block, start + timedelta(days=1)))
                    if start == original:
                        break
            occupy(start)
            starts[('block', block['id'])] = start
            if start != original:
                connection.execute(
                    'UPDATE food_plan_blocks SET start_date = ?, updated_at = ? WHERE id = ?',
                    (start.isoformat(), now, block['id']),
                )
                self.move_segment_companions(connection, companions, block['id'], start.isoformat())

    def repack(self, connection, start_from=None):
        """把未来的排期块从指定日期（默认今天）起依次排开；进行中的观察不可压，撞到暂停段就跳到暂停结束后继续。
        与其他排敏并排的同科已通过食物不占排期，跟着同期的块走。"""
        cursor = today_cn()
        if start_from is not None and start_from - timedelta(days=1) > cursor:
            cursor = start_from - timedelta(days=1)
        # 跟随的块最早可落在这一天：它可以贴着进行中的观察，不必等观察结束
        floor_date = cursor + timedelta(days=1)
        for interval in self.block_intervals_in(connection, include_rounds=True):
            if interval['kind'] != 'round':
                continue
            end = date.fromisoformat(interval['end'])
            if end > cursor:
                cursor = end
        # 暂停段 + 排敏进行中的排期都是障碍；进行中的排期本身不参与重排
        pauses = [
            (date.fromisoformat(row['start_date']), date.fromisoformat(row['end_date']))
            for row in connection.execute('SELECT start_date, end_date FROM food_pauses')
        ]
        obstacles = pauses + self.fixed_block_intervals(connection)
        now = datetime.now(CN_TZ).isoformat()
        fixed = self.active_round_intervals(connection)
        # 跟随关系按日期推导，排完一轮后可能变（落单的同科块被排到另一个同科块旁边，就成了跟随者、不再占链）：
        # 排到跟随关系不再变化为止，保证「一键重排」连按两次结果一样；没有同科块时第二轮直接结束
        previous = None
        for _ in range(3):
            order = [dict(row) for row in connection.execute(
                "SELECT * FROM food_plan_blocks WHERE status = 'scheduled' "
                "AND food_id NOT IN (SELECT food_id FROM food_rounds WHERE status = 'active') "
                "ORDER BY start_date, id"
            )]
            riding = self.riding_blocks(connection, order, fixed)
            if riding == previous:
                break
            previous = riding
            companions = self.snapshot_segment_companions(connection, order)
            starts = {('fixed', start.isoformat()): start for start, _ in fixed}
            chain_cursor = cursor
            for block in order:
                if block['id'] in riding:
                    continue
                start = chain_cursor + timedelta(days=1)
                end = start + timedelta(days=block['days'] - 1)
                overlap = True
                while overlap:
                    overlap = False
                    for ob_start, ob_end in obstacles:
                        if start <= ob_end and end >= ob_start:
                            start = ob_end + timedelta(days=1)
                            end = start + timedelta(days=block['days'] - 1)
                            overlap = True
                chain_cursor = end
                starts[('block', block['id'])] = start
                if start.isoformat() != block['start_date']:
                    connection.execute(
                        'UPDATE food_plan_blocks SET start_date = ?, updated_at = ? WHERE id = ?',
                        (start.isoformat(), now, block['id']),
                    )
                    self.move_segment_companions(connection, companions, block['id'], start.isoformat())
            # 跟随的块不早于重排起点（贴着进行中的观察时也只排到明天起，今天及以前排不进）；
            # 两种半新食材排在同一天第一次吃的也一并错开
            self.settle_riders(connection, order, riding, starts, pauses, now, companions,
                               earliest=lambda block: floor_date, stagger_all=True)

    def repack_schedule(self, start_date=None):
        start = None
        if start_date:
            start = parse_date(start_date, '重排开始日期', allow_future=True)
            if start < today_cn():
                raise FoodLibraryError('只能从今天或之后的日期开始重排')
        with self.connect() as connection:
            self.repack(connection, start)
            return self.schedule_in(connection)

    def update_round(self, identifier, data):
        with self.connect() as connection:
            row = connection.execute('SELECT * FROM food_rounds WHERE id = ?', (identifier,)).fetchone()
            if row is None:
                raise FoodLibraryError('观察轮次已不存在，请刷新后重试', 404)
            if row['status'] != 'active':
                raise FoodLibraryError('只有进行中的观察可以调整')
            days = data.get('observe_days')
            if type(days) is not int or not 1 <= days <= 14:
                raise FoodLibraryError('观察天数只能是 1 到 14 天')
            if days == row['observe_days']:
                raise FoodLibraryError('没有需要修改的内容')
            eaten = len(self.round_eaten_dates(connection, identifier))
            if days <= eaten:
                raise FoodLibraryError('观察天数不能少于已吃天数')
            connection.execute(
                'UPDATE food_rounds SET observe_days = ? WHERE id = ?',
                (days, identifier)
            )
            # 与轮次同起同止的常规计划（同段搭配食物）跟随一起调整天数；跨多段的连续计划不受影响
            connection.execute(
                'UPDATE food_normal_plans SET days = ? WHERE start_date = ? AND days = ?',
                (days, row['start_date'], row['observe_days']),
            )
            return self.schedule_in(connection)

    def update_block(self, identifier, data):
        with self.connect() as connection:
            row = connection.execute('SELECT * FROM food_plan_blocks WHERE id = ?', (identifier,)).fetchone()
            if row is None:
                raise FoodLibraryError('计划区块已不存在，请刷新后重试', 404)
            block = dict(row)
            today = today_cn()
            updates = {}
            strict = parse_strict(data)
            strict_changed = False
            if strict is not None:
                # 排敏方式由家长选（同科已通过的食物选了严苛就按纯新对待），按食物记；纯新本来就严苛，不用选
                if block['food_id'] not in family_passed_foods(connection):
                    raise FoodLibraryError('纯新食材本来就按严苛排敏，不用选排敏方式')
                current = connection.execute(
                    'SELECT strict_screening FROM foods WHERE id = ?', (block['food_id'],)).fetchone()[0]
                strict_changed = bool(current) != strict
            if 'start_date' in data:
                start = parse_date(data['start_date'], '开始日期', allow_future=True)
                if block['status'] != 'scheduled':
                    raise FoodLibraryError('进行中或已完成的计划不能再移动', 409)
                if start <= today:
                    raise FoodLibraryError('计划只能移动到今天之后')
                updates['start_date'] = start.isoformat()
            if 'days' in data:
                days = data.get('days')
                if type(days) is not int or not 1 <= days <= 14:
                    raise FoodLibraryError('观察天数只能是 1 到 14 天')
                latest = connection.execute(
                    'SELECT * FROM food_rounds WHERE food_id = ? ORDER BY id DESC LIMIT 1', (block['food_id'],)
                ).fetchone()
                if latest is not None and latest['status'] == 'active':
                    eaten = len(self.round_eaten_dates(connection, latest['id']))
                    if days <= eaten or days < block['days']:
                        raise FoodLibraryError('进行中的观察只能延长，且不能少于已吃天数')
                updates['days'] = days
            if 'meal' in data:
                if data['meal'] not in BLOCK_MEALS:
                    raise FoodLibraryError('餐次只能是早餐、午餐、下午茶或晚餐')
                updates['meal'] = data['meal']
            if 'food_id' in data:
                new_food_id = data.get('food_id')
                if type(new_food_id) is not int or new_food_id == block['food_id']:
                    raise FoodLibraryError('请选择要替换的新食物')
                if block['status'] != 'scheduled':
                    raise FoodLibraryError('进行中的排敏不能再替换食物', 409)
                new_food = connection.execute(
                    'SELECT name FROM foods WHERE id = ?', (new_food_id,)
                ).fetchone()
                if new_food is None:
                    raise FoodLibraryError('替换的食物已不存在，请刷新后重试', 404)
                # 观察已开始（有进行中轮次或已记录过进食）就不能换食物，否则归因失效
                old_latest = connection.execute(
                    'SELECT * FROM food_rounds WHERE food_id = ? ORDER BY id DESC LIMIT 1', (block['food_id'],)
                ).fetchone()
                if old_latest is not None and old_latest['status'] == 'active':
                    raise FoodLibraryError('这个排敏已在观察中，不能替换食物；可改为某天不吃', 409)
                if connection.execute(
                    'SELECT 1 FROM food_entries WHERE food_id = ? AND date >= ? LIMIT 1',
                    (block['food_id'], block['start_date']),
                ).fetchone() is not None:
                    raise FoodLibraryError('这个排敏已记录过进食，不能替换食物', 409)
                # 新食物必须从未排敏（与插入排敏的校验一致）
                if connection.execute(
                    'SELECT 1 FROM food_rounds WHERE food_id = ? LIMIT 1', (new_food_id,)
                ).fetchone() is not None:
                    raise FoodLibraryError(f'「{new_food["name"]}」已排敏过，不能直接替换', 409)
                if connection.execute(
                    "SELECT 1 FROM food_plan_blocks WHERE food_id = ? AND status = 'scheduled' AND id != ?",
                    (new_food_id, identifier),
                ).fetchone() is not None:
                    raise FoodLibraryError(f'「{new_food["name"]}」已有排期', 409)
                updates['food_id'] = new_food_id
            if not updates and not strict_changed:
                raise FoodLibraryError('没有需要修改的内容')
            if strict_changed:
                connection.execute('UPDATE foods SET strict_screening = ? WHERE id = ?',
                                   (1 if strict else 0, block['food_id']))
            if updates:
                updates['updated_at'] = datetime.now(CN_TZ).isoformat()
                assignments = ', '.join(f'{key} = ?' for key in updates)
                connection.execute(
                    f'UPDATE food_plan_blocks SET {assignments} WHERE id = ?',
                    (*updates.values(), identifier),
                )
            if 'food_id' in updates and updates['food_id'] != block['food_id']:
                # 新食物已排期则移出队列；旧食物无轮次也不再排队时回到队列末尾等待重排
                connection.execute('DELETE FROM food_queue WHERE food_id = ?', (updates['food_id'],))
                self.requeue_food_if_orphan(connection, block['food_id'])
            if 'start_date' in updates and updates['start_date'] != block['start_date']:
                # 移动排期块时，同日起的常规计划（搭配食物）一起移动；跨段连续计划起始于更早日期，不受影响
                companions = self.snapshot_segment_companions(connection, [block])
                self.move_segment_companions(connection, companions, block['id'], updates['start_date'])
            if 'days' in updates and updates['days'] != block['days']:
                # 与本段同起同止的搭配计划跟随天数调整
                new_start = updates.get('start_date', block['start_date'])
                connection.execute(
                    'UPDATE food_normal_plans SET days = ? WHERE start_date = ? AND days = ?',
                    (updates['days'], new_start, block['days']),
                )
            return self.schedule_in(connection)

    def requeue_food_if_orphan(self, connection, food_id):
        """无轮次且不在队列的食物回到队列末尾（删块/换食物后旧食物的去向）。"""
        latest = connection.execute(
            'SELECT id FROM food_rounds WHERE food_id = ? ORDER BY id DESC LIMIT 1', (food_id,)
        ).fetchone()
        if latest is not None or connection.execute(
            'SELECT 1 FROM food_queue WHERE food_id = ?', (food_id,)
        ).fetchone() is not None:
            return
        connection.execute(
            'INSERT INTO food_queue (food_id, sort_order, observe_days, created_at) VALUES (?, ?, ?, ?)',
            (food_id,
             connection.execute('SELECT COALESCE(MAX(sort_order), -1) + 1 FROM food_queue').fetchone()[0],
             None, datetime.now(CN_TZ).isoformat()),
        )

    def delete_block(self, identifier, close_gap=False):
        with self.connect() as connection:
            row = connection.execute('SELECT * FROM food_plan_blocks WHERE id = ?', (identifier,)).fetchone()
            if row is None:
                raise FoodLibraryError('计划区块已不存在，请刷新后重试', 404)
            connection.execute('DELETE FROM food_plan_blocks WHERE id = ?', (identifier,))
            self.requeue_food_if_orphan(connection, row['food_id'])
            if close_gap:
                self.close_gap(
                    connection,
                    date.fromisoformat(row['start_date']),
                    date.fromisoformat(row['start_date']) + timedelta(days=row['days'] - 1),
                )
            return self.schedule_in(connection)

    def add_pause(self, data):
        start = parse_date(data.get('start_date'), '暂停开始日期', allow_future=True)
        end_value = data.get('end_date')
        try:
            end = date.fromisoformat(end_value) if isinstance(end_value, str) else None
        except ValueError:
            end = None
        if end is None or end.isoformat() != end_value:
            raise FoodLibraryError('请选择有效的暂停结束日期')
        if end < start:
            raise FoodLibraryError('暂停结束日期不能早于开始日期')
        reason = data.get('reason', '')
        if not isinstance(reason, str) or len(reason) > 50:
            raise FoodLibraryError('暂停原因最多 50 个字符')
        with self.connect() as connection:
            connection.execute(
                'INSERT INTO food_pauses (start_date, end_date, reason, source, created_at) VALUES (?, ?, ?, ?, ?)',
                (start.isoformat(), end.isoformat(), reason.strip(), 'manual', datetime.now(CN_TZ).isoformat()),
            )
            # 暂停生效后，与暂停段冲突的排期自动顺延到暂停段之后（更早的排期不动）
            self.shift_blocks_after_pauses(connection)
            return self.schedule_in(connection)

    def shift_blocks_after_pauses(self, connection):
        pauses = [
            (date.fromisoformat(row['start_date']), date.fromisoformat(row['end_date']))
            for row in connection.execute('SELECT start_date, end_date FROM food_pauses')
        ]
        # 进行中的观察也是障碍：顺延的排期不能压上去；排敏进行中的排期同样固定不动
        active_foods = self.active_food_ids(connection)
        obstacles = list(pauses) + self.fixed_block_intervals(connection)
        for row in connection.execute("SELECT start_date, observe_days FROM food_rounds WHERE status = 'active'"):
            obstacles.append((
                date.fromisoformat(row['start_date']),
                date.fromisoformat(row['start_date']) + timedelta(days=row['observe_days'] - 1),
            ))
        blocks = [dict(row) for row in connection.execute(
            "SELECT * FROM food_plan_blocks WHERE status = 'scheduled' ORDER BY start_date, id"
        )]
        companions = self.snapshot_segment_companions(connection, blocks)
        now = datetime.now(CN_TZ).isoformat()
        # 同科已通过的食物不占链：别的排期不必排在它后面，它跟着同期的块走（只能往后挪）
        movable = [block for block in blocks if block['food_id'] not in active_foods]
        fixed = self.active_round_intervals(connection)
        riding = self.riding_blocks(connection, movable, fixed)
        starts = {('fixed', start.isoformat()): start for start, _ in fixed}
        half_full = self.half_full_dates(connection)
        chain_end = None
        settled = None        # 最后一个未移动的排期（含其结束日）
        settled_end = None
        extended_for = None   # 已补过位的排期，避免重复延长
        extensions = []       # (排期, 需补到的空档末尾)
        for block in blocks:
            if block['food_id'] in active_foods:
                # 排敏进行中的排期不顺延，只把链尾推到它的结束日，让后面的排期接在它之后
                fixed_end = date.fromisoformat(block['start_date']) + timedelta(days=block['days'] - 1)
                chain_end = fixed_end if chain_end is None or fixed_end > chain_end else chain_end
                continue
            if block['id'] in riding:
                continue
            original = date.fromisoformat(block['start_date'])
            start = original
            if chain_end is not None and start <= chain_end:
                start = chain_end + timedelta(days=1)
            first_pause = None

            def clear(candidate):
                # 避开障碍（暂停段、进行中的观察/排期），并记下撞到的第一个暂停段（补位逻辑要用）
                nonlocal first_pause
                end = candidate + timedelta(days=block['days'] - 1)
                overlap = True
                while overlap:
                    overlap = False
                    for ob_start, ob_end in obstacles:
                        if candidate <= ob_end and end >= ob_start:
                            if first_pause is None and (ob_start, ob_end) in pauses:
                                first_pause = ob_start
                            candidate = ob_end + timedelta(days=1)
                            end = candidate + timedelta(days=block['days'] - 1)
                            overlap = True
                return candidate, end

            start, end = clear(start)
            moved = start != original
            if moved:
                # 这天已经有两种按并行排敏的食材第一次吃的，严苛的不去挤（同一天最多两种）
                while start.isoformat() in half_full:
                    start, end = clear(start + timedelta(days=1))
            if moved:
                connection.execute(
                    'UPDATE food_plan_blocks SET start_date = ?, updated_at = ? WHERE id = ?',
                    (start.isoformat(), now, block['id']),
                )
                self.move_segment_companions(connection, companions, block['id'], start.isoformat())
                # 首个因暂停挪走的排期：把它空出的暂停前日子补给前一个未移动的排期
                next_pauses = [p[0] for p in pauses if p[0] > settled_end] if settled_end else []
                if (first_pause is not None and settled is not None
                        and settled is not extended_for
                        and next_pauses and min(next_pauses) == first_pause):
                    extensions.append((settled, first_pause - timedelta(days=1)))
                    extended_for = settled
            else:
                settled = block
                settled_end = end
            chain_end = end
            starts[('block', block['id'])] = start
        self.settle_riders(connection, movable, riding, starts, pauses, now, companions,
                           earliest=lambda block: date.fromisoformat(block['start_date']))
        for block, gap_end in extensions:
            latest = connection.execute(
                'SELECT * FROM food_rounds WHERE food_id = ? ORDER BY id DESC LIMIT 1', (block['food_id'],)
            ).fetchone()
            if latest is None or latest['status'] == 'active':
                add_days_count = (gap_end - (date.fromisoformat(block['start_date']) + timedelta(days=block['days'] - 1))).days
                if add_days_count > 0:
                    new_days = min(block['days'] + add_days_count, 14)
                    connection.execute(
                        'UPDATE food_plan_blocks SET days = ?, updated_at = ? WHERE id = ?',
                        (new_days, now, block['id']),
                    )
                    if latest is not None and latest['status'] == 'active':
                        # 进行中的观察同步拉长轮次，判定顺延
                        cover = (gap_end - date.fromisoformat(latest['start_date'])).days + 1
                        connection.execute(
                            'UPDATE food_rounds SET observe_days = ? WHERE id = ?',
                            (min(max(latest['observe_days'], cover), 14), latest['id']),
                        )

    def insert_block(self, data):
        """在指定日期插入一个新食物的排敏；不覆盖暂停段（自动避让），与现有排期重叠时按策略处理。
        strict：排敏方式，由家长选——同科已通过的食物选「严苛排敏」就按纯新对待（记到食物上，以后都按这个来）；
        并行的一律与同期的新食物一起排，不挤占现有排敏。"""
        food_id = data.get('food_id')
        if type(food_id) is not int:
            raise FoodLibraryError('请选择有效食物')
        strict = parse_strict(data)
        days = data.get('days')
        if type(days) is not int or not 1 <= days <= 14:
            raise FoodLibraryError('观察天数只能是 1 到 14 天')
        start = parse_date(data.get('start_date'), '开始日期', allow_future=True)
        strategy = data.get('strategy') or 'defer'
        if strategy not in ('defer', 'overlap'):
            raise FoodLibraryError('不支持的重叠处理方式')
        meal = data.get('meal', 'lunch')
        if meal not in BLOCK_MEALS:
            raise FoodLibraryError('餐次只能是早餐、午餐、下午茶或晚餐')
        today = today_cn()
        if start < today:
            raise FoodLibraryError('只能从今天或之后的日期插入')
        with self.connect() as connection:
            if connection.execute('SELECT 1 FROM foods WHERE id = ?', (food_id,)).fetchone() is None:
                raise FoodLibraryError('该食物已不存在，请刷新后重试', 404)
            latest = connection.execute(
                'SELECT * FROM food_rounds WHERE food_id = ? ORDER BY id DESC LIMIT 1', (food_id,)
            ).fetchone()
            if latest is not None:
                raise FoodLibraryError('只有未排敏的食物才能插入排敏', 409)
            if connection.execute(
                "SELECT 1 FROM food_plan_blocks WHERE food_id = ? AND status = 'scheduled'", (food_id,)
            ).fetchone():
                raise FoodLibraryError('该食物已有排期，请在排期一览用「改」调整', 409)
            family_passed = food_id in family_passed_foods(connection)
            if strict is not None and family_passed:
                # 排敏方式按食物记：这次选了，以后重排、再排、记录提醒都沿用（纯新本来就严苛，不用记）
                connection.execute('UPDATE foods SET strict_screening = ? WHERE id = ?', (1 if strict else 0, food_id))
            chosen = connection.execute('SELECT strict_screening FROM foods WHERE id = ?', (food_id,)).fetchone()[0]
            strict_now = not family_passed or bool(chosen)
            # 永不覆盖暂停段：撞上就顺到暂停结束后再试
            pauses = [
                (date.fromisoformat(row['start_date']), date.fromisoformat(row['end_date']))
                for row in connection.execute('SELECT start_date, end_date FROM food_pauses')
            ]

            def clear_of_pauses(day):
                while True:
                    hit = next((p_end for p_start, p_end in pauses
                                if day <= p_end and day + timedelta(days=days - 1) >= p_start), None)
                    if hit is None:
                        return day
                    day = hit + timedelta(days=1)

            start = clear_of_pauses(start)
            if not strict_now:
                # 并行排敏：与谁同期都不算冲突，不让现有排敏顺延。没明确要求「保持」时仍避开名额已满的那天
                # （被暂停段顺延过去的日子也要看），明确要求保持就照放、由冲突提示去报
                if strategy != 'overlap':
                    daily = self.first_eaten_counts(connection, half_new_foods(connection))
                    while self.starter_room(daily, start.isoformat()) == 0:
                        start = clear_of_pauses(start + timedelta(days=1))
                strategy = 'overlap'
            if strategy != 'overlap':
                # 首次吃的搭配：同一天第一次吃的新食物最多两种（严苛的最多一种）。没明确要「保持」的新排期
                # 不落到名额已满的那天，往后找合适的一天：只看这天有没有两种按并行排的——这天原有的严苛排期
                # 不算，它会被下面的「顺延」挪走（或各留各的、报重叠冲突）
                daily = self.first_eaten_counts(connection, half_new_foods(connection))

                def no_room(day):
                    pure, half = daily.get(day.isoformat(), (0, 0))
                    return half >= 2

                while no_room(start):
                    start = clear_of_pauses(start + timedelta(days=1))
            end = start + timedelta(days=days - 1)
            now = datetime.now(CN_TZ).isoformat()
            cursor = connection.execute(
                'INSERT INTO food_plan_blocks (food_id, start_date, days, pinned, status, meal, created_at, updated_at) '
                "VALUES (?, ?, ?, 0, 'scheduled', ?, ?, ?)",
                (food_id, start.isoformat(), days, meal, now, now),
            )
            inserted_id = cursor.lastrowid
            if strategy == 'defer':
                self.shift_blocks_clear_of(connection, start, end, exclude_id=inserted_id)
            # 已在队列里的食物插入排期后移出队列
            connection.execute('DELETE FROM food_queue WHERE food_id = ?', (food_id,))
            return self.schedule_in(connection)

    def shift_blocks_clear_of(self, connection, obstacle_start, obstacle_end, exclude_id=None):
        """把与障碍区间（新插入的排敏）重叠的排期链式顺延到障碍之后，且避让暂停段、进行中的观察和排敏进行中的排期。"""
        active_foods = self.active_food_ids(connection)
        blocks = [dict(row) for row in connection.execute(
            "SELECT * FROM food_plan_blocks WHERE status = 'scheduled' ORDER BY start_date, id"
        )]
        pauses = [
            (date.fromisoformat(row['start_date']), date.fromisoformat(row['end_date']))
            for row in connection.execute('SELECT start_date, end_date FROM food_pauses')
        ]
        obstacles = pauses + self.fixed_block_intervals(connection)
        for row in connection.execute("SELECT start_date, observe_days FROM food_rounds WHERE status = 'active'"):
            obstacles.append((
                date.fromisoformat(row['start_date']),
                date.fromisoformat(row['start_date']) + timedelta(days=row['observe_days'] - 1),
            ))
        now = datetime.now(CN_TZ).isoformat()
        moved_region = False
        cursor = None
        # 按并行排敏的食物不占链，也不为新插入的排敏让位（同期不算冲突）：跟着同期的块走，只能往后挪
        movable = [block for block in blocks
                   if block['id'] != exclude_id and block['food_id'] not in active_foods]
        inserted = next((block for block in blocks if block['id'] == exclude_id), None)
        half_new = half_new_foods(connection)
        fixed = self.active_round_intervals(connection)
        # 锚点只认原有的排期：并排的块跟着原来的搭档一起顺延，而不是留在新插入的块旁边
        riding = self.riding_blocks(connection, movable, fixed)
        starts = {('fixed', start.isoformat()): start for start, _ in fixed}
        # 已有两种按并行排敏的食材第一次吃的日期：严苛的排期让位时不落到这些天上
        half_full = self.half_full_dates(connection)
        if inserted is not None:
            # 新插入的那块（不论严苛还是并行）原地不动，可以当锚点
            starts[('block', exclude_id)] = obstacle_start
            for block in movable:
                # 原来就没有搭档、只和新插入的这块同期的并行排期：留在它旁边就行，不往后挤
                start = date.fromisoformat(block['start_date'])
                only_new = (start <= obstacle_end
                            and start + timedelta(days=block['days'] - 1) >= obstacle_start)
                if block['id'] not in riding and block['food_id'] in half_new and only_new:
                    riding[block['id']] = (('block', exclude_id), (start - obstacle_start).days)
        for block in blocks:
            if block['id'] == exclude_id:
                continue
            if block['food_id'] in active_foods:
                # 排敏进行中的排期不让位，链尾推到它的结束日，后续排期接在它之后
                fixed_end = date.fromisoformat(block['start_date']) + timedelta(days=block['days'] - 1)
                cursor = fixed_end if cursor is None or fixed_end > cursor else cursor
                continue
            if block['id'] in riding:
                continue
            original = date.fromisoformat(block['start_date'])
            start = original
            end = start + timedelta(days=block['days'] - 1)
            hits_obstacle = start <= obstacle_end and end >= obstacle_start
            if hits_obstacle:
                moved_region = True
            limit = None
            if hits_obstacle:
                # 撞上新插入块：让到障碍之后，且不早于链上前一块
                limit = obstacle_end if cursor is None or obstacle_end >= cursor else cursor
            elif moved_region and cursor is not None and start <= cursor:
                limit = cursor

            def clear(candidate):
                end = candidate + timedelta(days=block['days'] - 1)
                overlap = True
                while overlap:
                    overlap = False
                    for ob_start, ob_end in obstacles:
                        if candidate <= ob_end and end >= ob_start:
                            candidate = ob_end + timedelta(days=1)
                            end = candidate + timedelta(days=block['days'] - 1)
                            overlap = True
                return candidate, end

            if limit is not None:
                start, end = clear(limit + timedelta(days=1))
            if start != original:
                # 这天已经有两种按并行排敏的食材第一次吃的，严苛的不去挤（同一天最多两种）
                while start.isoformat() in half_full:
                    start, end = clear(start + timedelta(days=1))
            if start != original:
                connection.execute(
                    'UPDATE food_plan_blocks SET start_date = ?, updated_at = ? WHERE id = ?',
                    (start.isoformat(), now, block['id']),
                )
            cursor = end
            starts[('block', block['id'])] = start
        self.settle_riders(connection, movable, riding, starts, pauses, now, {},
                           earliest=lambda block: date.fromisoformat(block['start_date']))

    def update_pause(self, identifier, data):
        with self.connect() as connection:
            row = connection.execute('SELECT * FROM food_pauses WHERE id = ?', (identifier,)).fetchone()
            if row is None:
                raise FoodLibraryError('暂停段已不存在，请刷新后重试', 404)
            start = parse_date(data.get('start_date'), '暂停开始日期', allow_future=True)
            end_value = data.get('end_date')
            try:
                end = date.fromisoformat(end_value) if isinstance(end_value, str) else None
            except ValueError:
                end = None
            if end is None or end.isoformat() != end_value:
                raise FoodLibraryError('请选择有效的暂停结束日期')
            if end < start:
                raise FoodLibraryError('暂停结束日期不能早于开始日期')
            reason = data.get('reason', '')
            if not isinstance(reason, str) or len(reason) > 50:
                raise FoodLibraryError('暂停原因最多 50 个字符')
            if (start.isoformat() == row['start_date'] and end.isoformat() == row['end_date']
                    and reason.strip() == row['reason']):
                raise FoodLibraryError('没有需要修改的内容')
            old_start = date.fromisoformat(row['start_date'])
            old_end = date.fromisoformat(row['end_date'])
            connection.execute(
                'UPDATE food_pauses SET start_date = ?, end_date = ?, reason = ? WHERE id = ?',
                (start.isoformat(), end.isoformat(), reason.strip(), identifier),
            )
            # 与新时间段冲突的排期自动顺延（更早的排期不动），行为与新增暂停段一致
            self.shift_blocks_after_pauses(connection)
            if data.get('close_gap'):
                # 腾出的空档让后续排敏前移补上
                self.close_gap(connection, old_start, old_end)
            return self.schedule_in(connection)

    def snapshot_segment_companions(self, connection, blocks):
        """在块被移动前预记录各自的搭配常规计划（同日起）；先取快照，避免块移动后起始日互相污染。"""
        plans = [dict(row) for row in connection.execute('SELECT id, start_date FROM food_normal_plans')]
        return {
            block['id']: [plan['id'] for plan in plans if plan['start_date'] == block['start_date']]
            for block in blocks
        }

    def move_segment_companions(self, connection, companions, block_id, new_start):
        """把某个排期块名下的搭配常规计划一起挪到新的起始日。"""
        for plan_id in companions.get(block_id, []):
            connection.execute(
                'UPDATE food_normal_plans SET start_date = ? WHERE id = ?', (new_start, plan_id)
            )

    def delete_pause(self, identifier, close_gap=False):
        with self.connect() as connection:
            row = connection.execute('SELECT * FROM food_pauses WHERE id = ?', (identifier,)).fetchone()
            if row is None:
                raise FoodLibraryError('暂停段已不存在，请刷新后重试', 404)
            connection.execute('DELETE FROM food_pauses WHERE id = ?', (identifier,))
            if close_gap:
                self.close_gap(connection, date.fromisoformat(row['start_date']), date.fromisoformat(row['end_date']))
            return self.schedule_in(connection)

    def close_gap(self, connection, gap_start, gap_end):
        """删除暂停段后把开始晚于空档的排期整体前移填补空档；更早的排期不动，途中避让剩余暂停段、进行中的观察和排敏进行中的排期。"""
        pauses = [
            (date.fromisoformat(row['start_date']), date.fromisoformat(row['end_date']))
            for row in connection.execute('SELECT start_date, end_date FROM food_pauses')
        ]
        obstacles = list(pauses)
        for row in connection.execute("SELECT start_date, observe_days FROM food_rounds WHERE status = 'active'"):
            start = date.fromisoformat(row['start_date'])
            obstacles.append((start, start + timedelta(days=row['observe_days'] - 1)))
        obstacles += self.fixed_block_intervals(connection)
        now = datetime.now(CN_TZ).isoformat()
        cursor = max(gap_start, today_cn()) - timedelta(days=1)
        origin = cursor + timedelta(days=1)
        movable = [dict(row) for row in connection.execute(
            "SELECT * FROM food_plan_blocks WHERE status = 'scheduled' AND start_date > ? "
            "AND food_id NOT IN (SELECT food_id FROM food_rounds WHERE status = 'active') "
            "ORDER BY start_date, id",
            (gap_end.isoformat(),)
        )]
        companions = self.snapshot_segment_companions(connection, movable)
        # 同科已通过的食物不占链：跟着同期的块一起前移补位，但不晚于原位
        fixed = self.active_round_intervals(connection)
        riding = self.riding_blocks(connection, movable, fixed)
        starts = {('fixed', start.isoformat()): start for start, _ in fixed}
        half_full = self.half_full_dates(connection)
        for block in movable:
            if block['id'] in riding:
                continue
            original = date.fromisoformat(block['start_date'])

            def clear(candidate):
                end = candidate + timedelta(days=block['days'] - 1)
                overlap = True
                while overlap:
                    overlap = False
                    for ob_start, ob_end in obstacles:
                        if candidate <= ob_end and end >= ob_start:
                            candidate = ob_end + timedelta(days=1)
                            end = candidate + timedelta(days=block['days'] - 1)
                            overlap = True
                return candidate, end

            start, end = clear(cursor + timedelta(days=1))
            if start < original:
                # 这天已经有两种按并行排敏的食材第一次吃的，严苛的不去挤（同一天最多两种）：再往后找一天
                while start.isoformat() in half_full:
                    start, end = clear(start + timedelta(days=1))
            if start >= original:
                # 前移不允许晚于原位；这块保持原样，链从它的原位继续
                cursor = original + timedelta(days=block['days'] - 1)
                starts[('block', block['id'])] = original
                continue
            connection.execute(
                'UPDATE food_plan_blocks SET start_date = ?, updated_at = ? WHERE id = ?',
                (start.isoformat(), now, block['id'])
            )
            self.move_segment_companions(connection, companions, block['id'], start.isoformat())
            cursor = end
            starts[('block', block['id'])] = start
        self.settle_riders(connection, movable, riding, starts, pauses, now, companions,
                           earliest=lambda block: origin,
                           latest=lambda block: date.fromisoformat(block['start_date']))

    def add_normal(self, data):
        raw_ids = data.get('food_ids')
        if raw_ids is None:
            single = data.get('food_id')
            raw_ids = [single] if type(single) is int else []
        if not isinstance(raw_ids, list) or not raw_ids or not all(type(item) is int for item in raw_ids):
            raise FoodLibraryError('请选择有效食物')
        food_ids = list(dict.fromkeys(raw_ids))
        start = parse_date(data.get('start_date'), '计划日期', allow_future=True)
        days = data.get('days', 1)
        if type(days) is not int or not 1 <= days <= 14:
            raise FoodLibraryError('常规计划最多连续 14 天')
        with self.connect() as connection:
            for food_id in food_ids:
                food = connection.execute(
                    'SELECT name FROM foods WHERE id = ?', (food_id,)
                ).fetchone()
                if food is None:
                    raise FoodLibraryError('该食物已不存在，请刷新后重试', 404)
                latest = connection.execute(
                    'SELECT * FROM food_rounds WHERE food_id = ? ORDER BY id DESC LIMIT 1', (food_id,)
                ).fetchone()
                if latest is None or latest['status'] != 'normal':
                    raise FoodLibraryError(f'「{food["name"]}」还不是已正常的食物，未排敏食物请加入排敏队列', 409)
            now = datetime.now(CN_TZ).isoformat()
            # 餐次可多选：传数组或逗号分隔字符串；旧值 all/both 视为午+晚
            meal = parse_meal_selection(data.get('meal', 'all'))
            portions = parse_portions(data.get('portions'))
            for food_id in food_ids:
                connection.execute(
                    'INSERT INTO food_normal_plans (food_id, start_date, days, meal, portions, created_at) '
                    'VALUES (?, ?, ?, ?, ?, ?)',
                    (food_id, start.isoformat(), days, meal, portions, now),
                )
            return self.schedule_in(connection)

    def update_normal(self, identifier, data):
        with self.connect() as connection:
            if connection.execute('SELECT 1 FROM food_normal_plans WHERE id = ?', (identifier,)).fetchone() is None:
                raise FoodLibraryError('常规计划已不存在，请刷新后重试', 404)
            if 'meal' not in data and 'portions' not in data:
                raise FoodLibraryError('没有需要修改的内容')
            updates = {}
            if 'meal' in data:
                updates['meal'] = parse_meal_selection(data['meal'])
            if 'portions' in data:
                updates['portions'] = parse_portions(data['portions'])
            assignments = ', '.join(f'{key} = ?' for key in updates)
            connection.execute(
                f'UPDATE food_normal_plans SET {assignments} WHERE id = ?',
                (*updates.values(), identifier))
            return self.schedule_in(connection)

    def delete_normal(self, identifier):
        with self.connect() as connection:
            if connection.execute('SELECT 1 FROM food_normal_plans WHERE id = ?', (identifier,)).fetchone() is None:
                raise FoodLibraryError('常规计划已不存在，请刷新后重试', 404)
            connection.execute('DELETE FROM food_normal_plans WHERE id = ?', (identifier,))
            return self.schedule_in(connection)

    # ---------- banner & prefill ----------

    def banner(self):
        with self.connect() as connection:
            today = today_cn().isoformat()
            items = []
            hidden = []  # 被「这天不吃」盖掉的计划食物：首页提供恢复入口
            rounds = self.latest_round_map(connection)
            overrides = self.menu_overrides_in(connection, today)

            def menu_meal(food_id, default_meal):
                override = overrides.get(food_id)
                value = default_meal if override is None else override['meal']
                if override is not None and override['meal'] == 'none':
                    return None
                return map_to_active(value)

            def planned_portions(food_id, default_portions):
                override = overrides.get(food_id)
                if override is None:
                    return stored_portions(default_portions)
                return stored_portions(override['portions']) if override['portions'] is not None \
                    else stored_portions(default_portions)
            names = {row['id']: row['name'] for row in connection.execute('SELECT id, name FROM foods')}
            # 干粉主食（谷薯类）按克直记：默认 6g，有备餐批次时前端仍优先按份
            gram_foods = {row['id'] for row in connection.execute(
                '''SELECT f.id FROM foods f JOIN categories c ON c.id = f.category_id
                   WHERE c.name = '谷薯类' ''')}
            # 记录侧不再存餐次：按各笔进食时间落槽推导"这食物今天在哪些槽吃过"
            meal_slots = self.get_meal_slots(connection)
            active_keys = [slot['key'] for slot in meal_slots]
            order_index = {key: index for index, key in enumerate(self.ACTIVE_MEALS)}

            def nearest_active(key):
                return min(active_keys, key=lambda active: (abs(order_index[active] - order_index[key]),
                                                            order_index[active]))

            def map_to_active(value):
                """计划槽归并到活跃槽：挂在不启用槽上的计划展示时并入最近的活跃槽。"""
                mapped, seen = [], set()
                for part in expand_normal_meal(value):
                    target = part if part in active_keys else nearest_active(part)
                    if target not in seen:
                        seen.add(target)
                        mapped.append(target)
                return ','.join(key for key in active_keys if key in seen)

            eaten_today_meals = {}
            for eaten_food_id, eaten_time in connection.execute(
                    'SELECT DISTINCT food_id, eaten_time FROM food_entries WHERE date = ?', (today,)):
                slot = slot_for_time(meal_slots, eaten_time)
                meals = eaten_today_meals.setdefault(eaten_food_id, [])
                if slot not in meals:
                    meals.append(slot)

            def eaten_fields(eaten_food_id):
                meals = [key for key in active_keys if key in eaten_today_meals.get(eaten_food_id, ())]
                return {'eaten_today': bool(meals), 'eaten_meals': meals}
            for food_id, latest in rounds.items():
                if latest['status'] != 'active':
                    continue
                eaten = self.round_eaten_dates(connection, latest['id'])
                eaten_days = len(eaten)
                observe_days = latest['observe_days']
                window_end = add_days(date.fromisoformat(latest['start_date']), observe_days - 1)
                if eaten_days >= observe_days:
                    items.append({
                        'kind': 'due', 'food_id': food_id, 'food': names.get(food_id),
                        'eaten_days': eaten_days, 'observe_days': observe_days,
                        'text': f'已吃满 {observe_days} 个进食日，可标记结果',
                    })
                elif latest['start_date'] <= today <= window_end:
                    position = eaten_days + (0 if today in eaten else 1)
                    meal = menu_meal(food_id, self.block_meal_in(connection, food_id, today))
                    if meal is not None:
                        items.append({
                            'kind': 'screening', 'food_id': food_id, 'food': names.get(food_id),
                            'position': position, 'eaten_days': eaten_days, 'observe_days': observe_days,
                            **eaten_fields(food_id), 'meal': meal,
                            'text': f'第{position}天/{observe_days}天',
                        })
                    else:
                        hidden.append({'food_id': food_id, 'food': names.get(food_id)})
            for row in connection.execute(
                "SELECT p.*, foods.name AS food_name FROM food_plan_blocks p JOIN foods ON foods.id = p.food_id "
                "WHERE p.status = 'scheduled' AND p.start_date <= ? AND date(p.start_date, '+' || (p.days - 1) || ' days') >= ? "
                "ORDER BY p.start_date", (today, today)
            ):
                latest = rounds.get(row['food_id'])
                if latest is not None:
                    continue
                index = (date.fromisoformat(today) - date.fromisoformat(row['start_date'])).days + 1
                meal = menu_meal(row['food_id'], row['meal'])
                if meal is not None:
                    items.append({
                        'kind': 'planned', 'food_id': row['food_id'], 'food': row['food_name'],
                        'position': index, 'observe_days': row['days'], 'block_id': row['id'],
                        **eaten_fields(row['food_id']), 'meal': meal,
                        'text': f'第{index}天/{row["days"]}天',
                    })
                else:
                    hidden.append({'food_id': row['food_id'], 'food': row['food_name']})
            for row in self.normal_plans_in(connection, today):
                meal = menu_meal(row['food_id'], row['meal'])
                if meal is not None:
                    items.append({
                        'kind': 'normal', 'food_id': row['food_id'], 'food': row['food_name'],
                        'plan_id': row['id'], 'portions': planned_portions(row['food_id'], row['portions']),
                        'gram_default': 6 if row['food_id'] in gram_foods else None,
                        **eaten_fields(row['food_id']), 'meal': meal, 'text': '',
                    })
                else:
                    hidden.append({'food_id': row['food_id'], 'food': row['food_name']})
            # 当日加菜：override 里当天不在任何计划中的食物（作为独立条目展示，可正常勾选记录）
            planned_ids = {item['food_id'] for item in items}
            for food_id, override in overrides.items():
                if food_id in planned_ids or override['meal'] == 'none':
                    continue
                food_row = connection.execute('SELECT name FROM foods WHERE id = ?', (food_id,)).fetchone()
                if food_row is None:
                    continue
                items.append({
                    'kind': 'extra', 'food_id': food_id, 'food': food_row['name'],
                    **eaten_fields(food_id), 'meal': map_to_active(override['meal']),
                    'portions': stored_portions(override['portions']),
                    'gram_default': 6 if food_id in gram_foods else None, 'text': '',
                })
            tomorrow = add_days(date.fromisoformat(today), 1)
            acked = {
                row['key'][len('banner_ack_'):] for row in connection.execute(
                    "SELECT key FROM food_settings WHERE key LIKE 'banner_ack_%'")
            }
            for row in connection.execute(
                "SELECT p.*, foods.name AS food_name FROM food_plan_blocks p JOIN foods ON foods.id = p.food_id "
                "WHERE p.status = 'scheduled' AND p.start_date = ? ORDER BY p.id", (tomorrow,)
            ):
                if str(row['id']) in acked:
                    continue
                items.append({
                    'kind': 'upcoming', 'block_id': row['id'], 'food_id': row['food_id'],
                    'food': row['food_name'], 'observe_days': row['days'],
                })
            override_meals = {food_id: row['meal'] for food_id, row in overrides.items()}
            return {'date': today, 'items': items, 'overrides': override_meals, 'hidden': hidden}

    def ack_banner(self, data):
        block_id = data.get('block_id')
        if type(block_id) is not int:
            raise FoodLibraryError('请提供有效的排期')
        with self.connect() as connection:
            if connection.execute('SELECT 1 FROM food_plan_blocks WHERE id = ?', (block_id,)).fetchone() is None:
                raise FoodLibraryError('排期已不存在，请刷新后重试', 404)
            existing = {f"banner_ack_{row['id']}" for row in connection.execute('SELECT id FROM food_plan_blocks')}
            stale = [row['key'] for row in connection.execute(
                "SELECT key FROM food_settings WHERE key LIKE 'banner_ack_%'") if row['key'] not in existing]
            for key in stale:
                connection.execute('DELETE FROM food_settings WHERE key = ?', (key,))
            connection.execute(
                'INSERT OR REPLACE INTO food_settings (key, value) VALUES (?, ?)',
                (f'banner_ack_{block_id}', today_cn().isoformat()),
            )
            return {'success': True}

    def block_meal_in(self, connection, food_id, day):
        row = connection.execute(
            "SELECT meal FROM food_plan_blocks WHERE food_id = ? AND status = 'scheduled' "
            'ORDER BY (start_date <= ? AND date(start_date, "+" || (days - 1) || " days") >= ?) DESC, id DESC LIMIT 1',
            (food_id, day, day),
        ).fetchone()
        return row['meal'] if row is not None else 'lunch'

    def menu_overrides_in(self, connection, day):
        return {row['food_id']: dict(row) for row in connection.execute(
            'SELECT food_id, meal, portions FROM food_menu_overrides WHERE date = ?', (day,))}

    def planned_meals_in(self, connection, food_id, day):
        """某天某食物的长期计划餐次集合：排敏块 + 进行中观察轮次 + 常规计划，不含当日覆盖。"""
        meals = set()
        for (meal,) in connection.execute(
                "SELECT meal FROM food_plan_blocks WHERE food_id = ? AND status = 'scheduled' "
                "AND start_date <= ? AND date(start_date, '+' || (days - 1) || ' days') >= ?",
                (food_id, day, day)):
            meals.update(expand_normal_meal(meal))
        for (start_date, observe_days) in connection.execute(
                "SELECT start_date, observe_days FROM food_rounds WHERE food_id = ? AND status = 'active'",
                (food_id,)):
            if start_date <= day <= add_days(date.fromisoformat(start_date), observe_days - 1):
                meals.update(expand_normal_meal(self.block_meal_in(connection, food_id, day)))
                break
        for (meal,) in connection.execute(
                'SELECT meal FROM food_normal_plans WHERE food_id = ? '
                "AND start_date <= ? AND date(start_date, '+' || (days - 1) || ' days') >= ?",
                (food_id, day, day)):
            meals.update(expand_normal_meal(meal))
        return meals

    def normal_plans_in(self, connection, day):
        """当天常规计划按食物归并：同食物多段计划合成一条，餐次取并集、份数按餐合并，
        首段作为编辑锚点（plan_id/portions）。避免同食物多段在同一天重复展示或互相顶掉。"""
        grouped = {}
        for row in connection.execute(
                'SELECT n.*, foods.name AS food_name FROM food_normal_plans n JOIN foods ON foods.id = n.food_id '
                'WHERE n.start_date <= ? AND date(n.start_date, "+" || (n.days - 1) || " days") >= ? '
                'ORDER BY n.start_date, n.id', (day, day),
        ):
            meals = expand_normal_meal(row['meal'])
            item = grouped.get(row['food_id'])
            if item is None:
                item = dict(row)
                item['_meals'] = list(meals)
                item['_portions'] = {}
                grouped[row['food_id']] = item
            else:
                item['_meals'] = list(dict.fromkeys(item['_meals'] + meals))
            portions = stored_portions(row['portions'])
            if portions is not None:
                if isinstance(portions, dict):
                    item['_portions'].update(
                        {key: value for key, value in portions.items() if value is not None})
                else:
                    for meal in meals:
                        item['_portions'][meal] = portions
        items = []
        for item in grouped.values():
            meals = [meal for meal in NORMAL_MEALS if meal in item['_meals']]
            values = [item['_portions'][meal] for meal in meals if meal in item['_portions']]
            if not values:
                item['portions'] = None
            elif len(values) == len(meals) and len(set(values)) == 1:
                item['portions'] = values[0]
            else:
                item['portions'] = json.dumps(
                    {meal: item['_portions'][meal] for meal in meals if meal in item['_portions']},
                    ensure_ascii=False)
            item['meal'] = ','.join(meals)
            del item['_meals']
            del item['_portions']
            items.append(item)
        return items

    def set_menu_override(self, data):
        # 允许未来日期：排期页可对任意一天做临时餐次调整；days>1 时连续多天一起调。
        # merge 增量语义以「当天计划餐次 ∪ 现有覆盖」为基数：
        #   add=并入所选餐次（加菜/替换的新食物）、remove=移除所选餐次（这餐不吃/替换的旧食物）、
        #   move=锚定餐次换成所选餐次（换到别的餐）；缺省仍是整组替换（改份数等走这条）。
        start = parse_date(data.get('date'), '日期', allow_future=True)
        days = data.get('days', 1)
        if type(days) is not int or not 1 <= days <= 14:
            raise FoodLibraryError('连续调整最多 14 天')
        day_list = [(start + timedelta(days=offset)).isoformat() for offset in range(days)]
        food_id = data.get('food_id')
        if type(food_id) is not int:
            raise FoodLibraryError('请选择有效食物')
        meal = data.get('meal')
        merge = data.get('merge')
        if merge not in (None, 'add', 'remove', 'move'):
            raise FoodLibraryError('餐次调整选项无效')
        if meal == 'default':
            merge = None
        elif meal != 'none':
            try:
                meal = parse_meal_selection(meal)
            except FoodLibraryError:
                raise FoodLibraryError('餐次调整选项无效')
        anchor = None
        if merge == 'move':
            anchor = data.get('anchor_meal')
            if anchor is not None and anchor not in NORMAL_MEALS:
                raise FoodLibraryError('餐次调整选项无效')
        has_portions = 'portions' in data
        with self.connect() as connection:
            if connection.execute('SELECT 1 FROM foods WHERE id = ?', (food_id,)).fetchone() is None:
                raise FoodLibraryError('该食物已不存在，请刷新后重试', 404)
            for day in day_list:
                existing = connection.execute(
                    'SELECT meal, portions FROM food_menu_overrides WHERE date = ? AND food_id = ?',
                    (day, food_id)).fetchone()
                if merge is None:
                    if meal == 'default':
                        connection.execute(
                            'DELETE FROM food_menu_overrides WHERE date = ? AND food_id = ?', (day, food_id))
                        continue
                    stored_meal = meal
                    portions = parse_portions(data.get('portions')) if meal != 'none' else None
                else:
                    # 覆盖一旦存在就整体代表当天生效餐次：以它为基数演化，
                    # 不再并入长期计划（否则之前被换掉/移除的计划餐次会复活）；
                    # 没有覆盖时才以当天计划餐次为基数
                    if existing is None:
                        base = self.planned_meals_in(connection, food_id, day)
                    elif existing['meal'] == 'none':
                        base = set()
                    else:
                        base = set(expand_normal_meal(existing['meal']))
                    chosen = set(expand_normal_meal(meal))
                    if merge == 'add':
                        final = base | chosen
                    elif merge == 'remove':
                        final = base - chosen
                    elif anchor is None:
                        final = chosen
                    else:
                        final = (base - {anchor}) | chosen
                    stored_meal = ','.join(m for m in NORMAL_MEALS if m in final) or 'none'
                    if stored_meal == 'none':
                        portions = None
                    elif has_portions:
                        portions = parse_portions(data['portions'])
                    else:
                        portions = existing['portions'] if existing is not None else None
                connection.execute(
                    'INSERT OR REPLACE INTO food_menu_overrides (date, food_id, meal, portions) '
                    'VALUES (?, ?, ?, ?)', (day, food_id, stored_meal, portions))
        # banner 在事务外重查，避免嵌套连接锁库
        result = self.banner()
        result['success'] = True
        return result

    def plans_for_date(self, value):
        """某天的进食计划（排敏块 + 进行中轮次 + 常规计划 + 当日加菜），带餐次并应用当日覆盖。

        meal：四餐单值或逗号多选（午+晚输出为 both）；
        覆盖为 none 的不返回。"""
        selected = parse_date(value)
        with self.connect() as connection:
            end = selected.isoformat()
            rounds = self.latest_round_map(connection)
            overrides = self.menu_overrides_in(connection, end)
            names = {row['id']: row['name'] for row in connection.execute('SELECT id, name FROM foods')}
            # 与 banner 一致：计划槽归并到活跃槽，挂在不启用槽上的计划并入最近的活跃槽
            active_keys = [slot['key'] for slot in self.get_meal_slots(connection)]
            order_index = {key: index for index, key in enumerate(self.ACTIVE_MEALS)}

            def map_to_active(value):
                mapped, seen = [], set()
                for part in expand_normal_meal(value):
                    if part not in active_keys:
                        part = min(active_keys, key=lambda active: (
                            abs(order_index[active] - order_index[part]), order_index[active]))
                    if part not in seen:
                        seen.add(part)
                        mapped.append(part)
                return ','.join(key for key in active_keys if key in seen)

            # 干粉主食（谷薯类）按克直记：默认 6g，有备餐批次时前端仍优先按份
            gram_foods = {row['id'] for row in connection.execute(
                '''SELECT f.id FROM foods f JOIN categories c ON c.id = f.category_id
                   WHERE c.name = '谷薯类' ''')}
            items = []

            def push(item):
                item['meal'] = map_to_active(item.get('meal', 'lunch'))
                override = overrides.get(item['food_id'])
                if override is None:
                    items.append(item)
                    return
                if override['meal'] == 'none':
                    return
                item['meal'] = map_to_active(override['meal'])
                if override['portions'] is not None:
                    item['portions'] = stored_portions(override['portions'])
                items.append(item)

            # 进行中的观察：当天窗口内的轮次（预填时按 keep 记录）
            for food_id, latest in rounds.items():
                if latest['status'] != 'active':
                    continue
                start = date.fromisoformat(latest['start_date'])
                round_end = start + timedelta(days=latest['observe_days'] - 1)
                if not start <= selected <= round_end:
                    continue
                block = connection.execute(
                    "SELECT meal FROM food_plan_blocks WHERE food_id = ? AND status = 'scheduled' "
                    'ORDER BY (start_date <= ? AND date(start_date, "+" || (days - 1) || " days") >= ?) DESC, id DESC LIMIT 1',
                    (food_id, end, end),
                ).fetchone()
                push({
                    'food_id': food_id, 'food_name': names.get(food_id),
                    'is_new': True, 'started': True,
                    'position': (selected - start).days + 1,
                    'observe_days': latest['observe_days'],
                    'meal': block['meal'] if block is not None else 'lunch',
                })
            for row in connection.execute(
                "SELECT p.*, foods.name AS food_name FROM food_plan_blocks p JOIN foods ON foods.id = p.food_id "
                "WHERE p.status = 'scheduled' AND p.start_date <= ? AND date(p.start_date, '+' || (p.days - 1) || ' days') >= ?",
                (end, end),
            ):
                if rounds.get(row['food_id']) is not None:
                    continue
                index = (selected - date.fromisoformat(row['start_date'])).days + 1
                push({
                    'food_id': row['food_id'], 'food_name': row['food_name'],
                    'is_new': True, 'position': index, 'observe_days': row['days'],
                    'meal': row['meal'],
                })
            for row in self.normal_plans_in(connection, end):
                push({'food_id': row['food_id'], 'food_name': row['food_name'],
                      'is_new': False, 'meal': row['meal'], 'portions': stored_portions(row['portions'])})
            # 当日加菜：override 里当天不在任何计划中的食物
            planned_ids = {item['food_id'] for item in items}
            for food_id, override in overrides.items():
                if food_id in planned_ids or override['meal'] == 'none':
                    continue
                food_row = connection.execute('SELECT name FROM foods WHERE id = ?', (food_id,)).fetchone()
                if food_row is None:
                    continue
                items.append({'food_id': food_id, 'food_name': food_row['name'],
                              'is_new': False, 'extra': True,
                              'meal': map_to_active(override['meal']),
                              'portions': stored_portions(override['portions'])})
            return {'date': end, 'items': items}

    # ---------- stats ----------

    def stats(self):
        with self.connect() as connection:
            foods = self.food_rows(connection)
            rounds = self.latest_round_map(connection)
            counts = {'untouched': 0, 'screening': 0, 'normal': 0, 'allergic': 0}
            coverage = {}
            for food in foods:
                status = self.food_status(food, rounds.get(food['id']))
                food['status'] = status
                counts[status] += 1
                # 覆盖统计按科属（同科过敏原相近更有参考意义）；未归科的按品类
                name = food.get('family') or food['category_name'] or '未分组'
                entry = coverage.setdefault(
                    name,
                    {'name': name, 'emoji': food['category_emoji'] or '🍚',
                     'high_allergen': False, 'total': 0, 'tried': 0},
                )
                entry['total'] += 1
                entry['high_allergen'] = entry['high_allergen'] or bool(food['is_high_allergen'])
                if status != 'untouched':
                    entry['tried'] += 1
            ordered_coverage = [coverage.pop(family) for family in FAMILY_PRESETS if family in coverage]
            ordered_coverage.extend(coverage.values())
            month_prefix = today_cn().strftime('%Y-%m')
            monthly = []
            seen = set()
            for row in connection.execute(
                'SELECT r.food_id, r.start_date, f.name AS food_name FROM food_rounds r '
                'JOIN foods f ON f.id = r.food_id ORDER BY r.id'
            ):
                if row['food_id'] in seen or not row['start_date'].startswith(month_prefix):
                    continue
                seen.add(row['food_id'])
                monthly.append({'food': row['food_name'], 'date': row['start_date']})
            taste = {'like': [], 'reject': []}
            for row in connection.execute(
                "SELECT food_name, rating, COUNT(*) AS total FROM food_entries "
                "WHERE rating IN ('喜欢', '拒绝') GROUP BY food_name, rating ORDER BY total DESC"
            ):
                entry = {'food': row['food_name'], 'count': row['total']}
                taste['like' if row['rating'] == '喜欢' else 'reject'].append(entry)
            allergic = []
            for food in foods:
                if food['status'] != 'allergic':
                    continue
                latest = rounds.get(food['id'])
                reactions = self.round_reactions(connection, latest['id']) if latest else []
                last_date = reactions[-1]['date'] if reactions else (latest['start_date'] if latest else '')
                allergic.append({
                    'food': food['name'], 'first_date': latest['start_date'] if latest else '',
                    'last_reaction': last_date,
                    'symptoms': sorted({item for row in reactions for item in row['symptoms']}),
                })
            return {
                'counts': counts,
                'tried': counts['screening'] + counts['normal'] + counts['allergic'],
                'coverage': ordered_coverage,
                'monthly': monthly,
                'taste': {'like': taste['like'][:5], 'reject': taste['reject']},
                'allergic': allergic,
            }


def register_food_screening(app, data_dir):
    store = FoodScreeningStore(data_dir)
    blueprint = Blueprint('food_screening', __name__, url_prefix='/api/screening')

    def payload():
        data = request.get_json(silent=True)
        if not isinstance(data, dict):
            raise FoodLibraryError('请提交有效的 JSON 对象')
        return data

    def identifier(value):
        if type(value) is not int or value <= 0:
            raise FoodLibraryError('无效的编号', 404)
        return value

    @blueprint.errorhandler(FoodLibraryError)
    def invalid_input(error):
        return jsonify({'success': False, 'error': str(error)}), error.status

    @blueprint.errorhandler(sqlite3.Error)
    @blueprint.errorhandler(OSError)
    def unavailable(error):
        current_app.logger.error('Food screening unavailable: %s', error)
        return jsonify({'success': False, 'error': '排敏数据暂时无法读写，请稍后重试'}), 503

    @blueprint.errorhandler(Exception)
    def unexpected(error):
        from werkzeug.exceptions import HTTPException
        if isinstance(error, HTTPException):
            return jsonify({'success': False, 'error': error.description}), error.code
        current_app.logger.exception('Food screening error: %s', error)
        return jsonify({'success': False, 'error': '排敏服务内部错误，请稍后重试'}), 500

    @blueprint.get('/board')
    def get_board():
        return jsonify(store.board())

    @blueprint.get('/settings')
    def get_settings():
        return jsonify(store.settings())

    @blueprint.put('/settings')
    def put_settings():
        result = store.save_settings(payload())
        return jsonify({'success': True, **result})

    @blueprint.post('/reactions')
    def post_reaction():
        store.add_reaction(payload())
        return jsonify({'success': True}), 201

    @blueprint.post('/verdict')
    def post_verdict():
        store.verdict(payload())
        return jsonify({'success': True})

    @blueprint.get('/queue')
    def get_queue():
        return jsonify(store.queue())

    @blueprint.post('/queue')
    def add_queue_item():
        result = store.queue_add(payload())
        return jsonify({'success': True, 'id': result}), 201

    @blueprint.route('/queue/<int:item_id>', methods=['PUT', 'DELETE'])
    def change_queue_item(item_id):
        if request.method == 'DELETE':
            store.queue_remove(item_id)
        else:
            store.queue_change(item_id, payload())
        return jsonify({'success': True})

    @blueprint.put('/queue/order')
    def reorder_queue():
        store.queue_reorder(payload().get('ids'))
        return jsonify({'success': True})

    @blueprint.get('/schedule')
    def get_schedule():
        return jsonify(store.schedule())

    @blueprint.post('/schedule/auto')
    def auto_pack():
        return jsonify({'success': True, **store.auto_schedule()})

    @blueprint.post('/menu-override')
    def menu_override():
        return jsonify(store.set_menu_override(request.get_json(silent=True) or {}))

    @blueprint.post('/schedule/repack')
    def repack_blocks():
        data = request.get_json(silent=True) or {}
        return jsonify({'success': True, **store.repack_schedule(data.get('start_date'))})

    @blueprint.route('/blocks/<int:block_id>', methods=['PUT', 'DELETE'])
    def change_block(block_id):
        identifier(block_id)
        if request.method == 'DELETE':
            close_gap = request.args.get('close_gap') == '1'
            return jsonify({'success': True, **store.delete_block(block_id, close_gap)})
        return jsonify({'success': True, **store.update_block(block_id, payload())})

    @blueprint.post('/blocks/insert')
    def insert_block():
        return jsonify({'success': True, **store.insert_block(payload())})

    @blueprint.put('/rounds/<int:round_id>')
    def change_round(round_id):
        identifier(round_id)
        return jsonify({'success': True, **store.update_round(round_id, payload())})

    @blueprint.post('/pauses')
    def add_pause_segment():
        return jsonify({'success': True, **store.add_pause(payload())})

    @blueprint.route('/pauses/<int:pause_id>', methods=['PUT', 'DELETE'])
    def remove_pause(pause_id):
        identifier(pause_id)
        if request.method == 'PUT':
            return jsonify({'success': True, **store.update_pause(pause_id, request.get_json(silent=True) or {})})
        close_gap = request.args.get('close_gap') == '1'
        return jsonify({'success': True, **store.delete_pause(pause_id, close_gap)})

    @blueprint.post('/normals')
    def add_normal_plan():
        return jsonify({'success': True, **store.add_normal(payload())})

    @blueprint.route('/normals/<int:plan_id>', methods=['PUT', 'DELETE'])
    def remove_normal(plan_id):
        identifier(plan_id)
        if request.method == 'PUT':
            return jsonify({'success': True, **store.update_normal(plan_id, payload())})
        return jsonify({'success': True, **store.delete_normal(plan_id)})

    @blueprint.get('/banner')
    def get_banner():
        return jsonify(store.banner())

    @blueprint.post('/banner/ack')
    def ack_banner():
        return jsonify(store.ack_banner(payload()))

    @blueprint.get('/plans')
    def get_plans():
        selected = request.args.get('date')
        if not selected:
            raise FoodLibraryError('请提供日期参数')
        return jsonify(store.plans_for_date(selected))

    @blueprint.get('/stats')
    def get_stats():
        return jsonify(store.stats())

    app.register_blueprint(blueprint)
