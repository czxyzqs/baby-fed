(() => {
    const element = name => document.getElementById(`planning-${name}`);
    const weekdays = ['一', '二', '三', '四', '五', '六', '日'];
    let schedule = null;
    // 首次排期是否已加载完 / 是否加载失败：页面上的按钮一打开就能点，数据却要等两个接口回来才有
    let scheduleLoaded = false;
    let scheduleLoadError = false;
    let monthCursor = null;
    let selectedDay = null;
    let movingBlock = null;
    let agendaPastExpanded = false;
    let paletteMap = {};
    // 排期视图：full = 排敏+常规计划；screening = 只看排敏线
    let viewMode = localStorage.getItem('planning-view') === 'screening' ? 'screening' : 'full';
    // 选段编辑：rangePicking 进行中、rangeAnchor 已点起始日、rangeSel 选定区间
    let rangePicking = false;
    let rangeAnchor = null;
    let rangeSel = null;

    // 按时间线出现顺序给食物轮换分配颜色：相邻排期必不同色，同一食物同色
    function buildColorMap() {
        const palette = ['seg-0', 'seg-1', 'seg-2'];
        const entries = [];
        (schedule.rounds || []).forEach(item => entries.push([item.food_id, item.start_date]));
        schedule.blocks.forEach(block => entries.push([block.food_id, block.start_date]));
        entries.sort((first, second) => first[1].localeCompare(second[1]));
        const order = [];
        entries.forEach(([foodId]) => { if (!order.includes(foodId)) order.push(foodId); });
        const map = {};
        order.forEach((foodId, index) => { map[foodId] = palette[index % palette.length]; });
        return map;
    }

    function node(tag, text, className = '') {
        const result = document.createElement(tag);
        if (text) result.textContent = text;
        if (className) result.className = className;
        return result;
    }

    function button(text, handler, className = 'planning-btn') {
        const result = node('button', text, className);
        result.type = 'button';
        result.addEventListener('click', handler);
        return result;
    }

    let messageTimer = null;
    function message(text = '', error = false) {
        const box = element('message');
        box.textContent = text;
        box.hidden = !text;
        box.dataset.error = String(error);
        if (messageTimer) clearTimeout(messageTimer);
        if (text) messageTimer = setTimeout(() => { box.hidden = true; }, 4000);
    }

    function toast(text) {
        window.showToast?.(text);
    }

    async function api(path, method = 'GET', data) {
        const response = await fetch(`/api/screening/${path}`, {
            method, cache: 'no-store',
            headers: data === undefined ? {} : { 'Content-Type': 'application/json' },
            body: data === undefined ? undefined : JSON.stringify(data)
        });
        const result = await response.json();
        if (!response.ok) throw new Error(result.error || '操作失败，请稍后重试');
        return result;
    }

    function foodName(id) {
        return schedule.foods[String(id)] || '?';
    }

    function iso(dateValue) {
        // 用本地日期字段拼接，避免 toISOString 转 UTC 造成东八区日期回退一天
        const year = dateValue.getFullYear();
        const month = String(dateValue.getMonth() + 1).padStart(2, '0');
        const day = String(dateValue.getDate()).padStart(2, '0');
        return `${year}-${month}-${day}`;
    }

    // ---------- 队列 ----------

    function renderQueue() {
        const list = element('queue-list');
        list.replaceChildren();
        if (!schedule.queue.length) {
            list.append(node('p', '队列为空。可从食物池添加未排敏食物，或直接自动生成排期。', 'planning-hint'));
            return;
        }
        schedule.queue.forEach((item, index) => {
            const row = node('div', '', 'planning-queue-item');
            row.dataset.id = item.id;
            const handle = button('☰', () => {}, 'planning-queue-handle');
            handle.setAttribute('aria-label', `长按拖动调整${item.food_name}的顺序`);
            const main = button('', () => {}, 'planning-queue-main');
            main.append(node('strong', item.food_name, 'planning-queue-name'));
            main.append(node('span',
                `${originTag(item)} · 观察${item.observe_days}天`,
                'planning-queue-meta'));
            main.addEventListener('click', () => queueItemDialog(item));
            const arrows = node('div', '', 'planning-queue-arrows');
            if (index > 0) {
                const up = button('↑', () => queueChange(item.id, { move: 'up' }), 'planning-move');
                up.setAttribute('aria-label', `${item.food_name}提前一位`);
                arrows.append(up);
            }
            if (index < schedule.queue.length - 1) {
                const down = button('↓', () => queueChange(item.id, { move: 'down' }), 'planning-move');
                down.setAttribute('aria-label', `${item.food_name}靠后一位`);
                arrows.append(down);
            }
            const remove = node('button', '✕', 'planning-agenda-del');
            remove.type = 'button';
            remove.setAttribute('aria-label', `移出队列：${item.food_name}`);
            remove.addEventListener('click', () => {
                if (window.confirm(`把「${item.food_name}」移出排敏队列？`)) {
                    actAndReload(() => api(`queue/${item.id}`, 'DELETE'));
                }
            });
            row.append(handle, main, arrows, remove);
            enableDrag(row, list, item);
            list.append(row);
        });
    }

    async function actAndReload(action) {
        try {
            await action();
            await reload();
            return true;
        } catch (error) {
            message(`操作失败：${error.message}`, true);
            return false;
        }
    }

    function queueItemDialog(item) {
        const body = node('div', '', 'planning-dialog-body');
        body.append(node('p',
            `${originTag(item)}${item.is_high_allergen ? ' 高致敏品类' : ''}`,
            'planning-hint'));
        const state = { days: item.observe_days };
        const daysLabel = node('label', '观察天数（1–14 天）');
        daysLabel.append(daysStepper(state, 1, 14));
        body.append(daysLabel);
        body.append(node('p', '调整顺序：点队列行的 ↑↓，或长按 ☰ 拖动。', 'planning-hint'));
        const footer = node('div', '', 'planning-actions');
        footer.append(button('移出队列', async () => {
            if (!window.confirm(`把「${item.food_name}」移出排敏队列？`)) return;
            if (await actAndReload(() => api(`queue/${item.id}`, 'DELETE'))) closeDialog();
        }, 'planning-btn red'));
        footer.append(button('保存', async () => {
            if (state.days !== item.observe_days) {
                if (!await actAndReload(() => api(`queue/${item.id}`, 'PUT', { observe_days: state.days }))) return;
            }
            closeDialog();
            toast(`已保存「${item.food_name}」`);
        }, 'planning-btn primary'));
        body.append(footer);
        openDialog(item.food_name, body);
    }

    function enableDrag(row, list, item) {
        const handle = row.querySelector('.planning-queue-handle');
        let active = false;
        let timer = null;
        let ghost = null;

        function begin(clientY) {
            active = true;
            row.classList.add('dragging');
            ghost = row.cloneNode(true);
            ghost.classList.add('ghost');
            ghost.classList.remove('dragging');
            const rect = row.getBoundingClientRect();
            ghost.style.width = `${rect.width}px`;
            ghost.style.left = `${rect.left}px`;
            document.body.append(ghost);
            positionGhost(clientY);
        }

        function positionGhost(clientY) {
            ghost.style.top = `${clientY - 24}px`;
        }

        function markTarget(clientY) {
            const others = [...list.children].filter(child => child !== row);
            others.forEach(child => child.classList.remove('drop-above'));
            const target = others.find(child => {
                const rect = child.getBoundingClientRect();
                return clientY < rect.top + rect.height / 2;
            });
            if (target) target.classList.add('drop-above');
            row.dataset.dropBefore = target ? target.dataset.id : '';
        }

        async function end() {
            clearTimeout(timer);
            if (!active) return;
            active = false;
            row.classList.remove('dragging');
            ghost?.remove();
            ghost = null;
            const before = row.dataset.dropBefore;
            [...list.children].forEach(child => child.classList.remove('drop-above'));
            const ids = schedule.queue.map(entry => entry.id);
            const from = ids.indexOf(item.id);
            ids.splice(from, 1);
            const insertAt = before ? ids.indexOf(Number(before)) : ids.length;
            ids.splice(insertAt < 0 ? ids.length : insertAt, 0, item.id);
            if (ids.join() === schedule.queue.map(entry => entry.id).join()) return;
            schedule.queue.sort((first, second) => ids.indexOf(first.id) - ids.indexOf(second.id));
            renderQueue();
            try {
                await api('queue/order', 'PUT', { ids });
                await reload();
            } catch (error) {
                message(`排序保存失败：${error.message}`, true);
                await reload();
            }
        }

        handle.addEventListener('pointerdown', event => {
            if (active) return;
            const y = event.clientY;
            if (event.pointerType === 'mouse') begin(y);
            else {
                timer = setTimeout(() => begin(y), 300);
                const cancel = moveEvent => {
                    if (Math.abs(moveEvent.clientY - y) > 10) {
                        clearTimeout(timer);
                        window.removeEventListener('pointermove', cancel);
                    }
                };
                window.addEventListener('pointermove', cancel);
            }
        });
        window.addEventListener('pointermove', event => {
            if (!active) return;
            event.preventDefault();
            positionGhost(event.clientY);
            markTarget(event.clientY);
        }, { passive: false });
        window.addEventListener('pointerup', end);
        window.addEventListener('pointercancel', end);
    }

    async function queueChange(id, data) {
        try {
            await api(`queue/${id}`, 'PUT', data);
            await reload();
        } catch (error) {
            message(`操作失败：${error.message}`, true);
        }
    }

    // ---------- 食物池弹窗（连续添加，已加入置灰） ----------

    // 食物池分组：有科属的按科（同科过敏原相近），未归科的按品类；科按既定顺序排列
    function poolGroups(foods) {
        const familyGroups = new Map();
        const categoryGroups = new Map();
        foods.forEach(food => {
            const groups = food.family ? familyGroups : categoryGroups;
            const key = food.family || food.category_name || '未分组';
            if (!groups.has(key)) groups.set(key, []);
            groups.get(key).push(food);
        });
        const order = window.FOOD_FAMILIES.order;
        const known = order.filter(family => familyGroups.has(family));
        const extra = [...familyGroups.keys()].filter(family => !order.includes(family))
            .sort((first, second) => first.localeCompare(second, 'zh'));
        const sections = [];
        const push = (name, groupFoods, emoji) => sections.push({
            label: `${emoji} ${name}${groupFoods.some(food => food.is_high_allergen) ? ' ⚠️' : ''}`,
            foods: groupFoods
        });
        [...known, ...extra].forEach(family =>
            push(family, familyGroups.get(family), window.FOOD_FAMILIES.emoji[family] || '🌿'));
        categoryGroups.forEach((groupFoods, name) =>
            push(name, groupFoods, groupFoods[0].category_emoji || '🍚'));
        return sections;
    }

    function originTag(item) {
        if (item.family) {
            return `${window.FOOD_FAMILIES.emoji[item.family] || '🌿'}${item.family}${item.is_high_allergen ? ' ⚠️' : ''}`;
        }
        return `${item.category_emoji || '🍚'}${item.category_name || ''}${item.is_high_allergen ? ' ⚠️' : ''}`;
    }

    function openQueuePicker() {
        if (!scheduleReady()) return;
        const body = node('div', '', 'planning-dialog-body');
        const label = node('label', '搜索食物或品类');
        const search = node('input', '', 'form-input');
        search.type = 'search';
        search.placeholder = '输入食物或品类名称';
        label.append(search);
        const list = node('div', '', 'planning-queue-picker-list');
        body.append(label, list);
        body.append(node('p', '只显示未排敏且未入队的食物，可连续点选多个。', 'planning-hint'));
        const render = () => renderQueuePicker(search, list);
        search.addEventListener('input', render);
        search.addEventListener('keydown', event => {
            if (event.key === 'Enter') event.preventDefault();
        });
        const footer = node('div', '', 'planning-actions');
        footer.append(button('完成', closeDialog, 'planning-btn primary'));
        body.append(footer);
        openDialog('从食物池添加', body);
        render();
        search.focus();
    }

    function renderQueuePicker(search, list) {
        const query = (search.value || '').trim().toLocaleLowerCase();
        list.replaceChildren();
        let matched = 0;
        poolGroups(boardFoods().filter(food => food.status === 'untouched' && !food.in_queue)).forEach(({ label, foods }) => {
            const filtered = foods.filter(food => `${food.name} ${label}`.toLocaleLowerCase().includes(query));
            if (!filtered.length) return;
            matched += filtered.length;
            list.append(node('h3', label, 'planning-group-title'));
            const group = node('div', '', 'planning-chip-group');
            filtered.forEach(food => {
                const chip = button(food.name, async () => {
                    try {
                        await api('queue', 'POST', { food_id: food.id });
                        await reload();
                        toast(`已加入队列：${food.name}`);
                        renderQueuePicker(search, list);
                    } catch (error) {
                        message(`添加失败：${error.message}`, true);
                    }
                }, 'planning-chip');
                group.append(window.FoodBadge?.attach(chip, food) || chip);
            });
            list.append(group);
        });
        if (!matched) list.append(node('p', '没有匹配的未排敏食物，可到辅食库添加。', 'planning-hint'));
    }

    function boardFoods() {
        return schedule.board_foods || [];
    }

    // 排敏方式由家长选：同科已通过的食物按纯新严苛排（strict_screening）还是并行排敏（可与新食物同期）。
    // 并行的就是原来的半新规则；选了严苛的在排期、冲突、每日名额上都按纯新对待
    const parallelFood = food => !!food?.family_passed && !food.strict_screening;
    const SCREENING_MODE_HINT = '严苛：按纯新对待，独占观察期，挤占的现有排敏顺延。并行：可与新食物同期排敏，不挤占现有排敏。';

    // 排敏方式的两个选项；点击回调收到 true=严苛 / false=并行
    function screeningModeChips(current, onPick) {
        const group = node('div', '', 'planning-chip-group');
        [[true, '严苛排敏'], [false, '并行排敏']].forEach(([value, label]) => {
            const chip = button(label, () => {
                onPick(value);
                [...group.children].forEach(child => child.classList.remove('active'));
                chip.classList.add('active');
            }, 'planning-chip' + (value === current ? ' active' : ''));
            group.append(chip);
        });
        return group;
    }

    // ---------- 冲突与移动 ----------

    // 冲突提示：观察窗重叠可以一键重排收拢；同一天第一次吃的新食物超过两种的只能手动错开
    function conflictHint(conflicts) {
        if (!conflicts.length) return '';
        return conflicts.some(conflict => conflict.reason !== 'same_start')
            ? '存在观察期重叠，可一键重排' : '有几天第一次吃的新食物超过两种，建议错开';
    }

    function renderConflicts() {
        const bar = element('conflicts');
        bar.replaceChildren();
        if (!schedule.conflicts.length) {
            bar.hidden = true;
            return;
        }
        bar.hidden = false;
        schedule.conflicts.slice(0, 4).forEach(conflict => {
            bar.append(node('p', conflict.reason === 'same_start'
                // 这一天第一次吃的新食物超过了两种（纯新最多一种），把同天的半新两两列出来
                ? `⚠️「${conflict.foods[0]}」与「${conflict.foods[1]}」排在同一天（${conflict.first.start.slice(5).replace('-', '/')}）第一次吃，同一天最多两种新食材，建议错开`
                : `⚠️「${conflict.foods[0]}」（${conflict.first.start} 起）与「${conflict.foods[1]}」（${conflict.second.start} 起）观察期重叠，建议间隔开`, 'planning-line'));
        });
    }

    function rangeDays(sel) {
        return sel ? Math.round((new Date(sel.end + 'T00:00:00') - new Date(sel.start + 'T00:00:00')) / 86400000) + 1 : 1;
    }

    function rangeLabel(sel) {
        const fmt = value => value.slice(5).replace('-', '/');
        return sel ? (sel.start === sel.end ? fmt(sel.start) : `${fmt(sel.start)}–${fmt(sel.end)}`) : '';
    }

    function exitRangeMode() {
        rangePicking = false;
        rangeAnchor = null;
        rangeSel = null;
        element('range').classList.remove('active');
        renderMovebar();
        renderCalendar();
        renderDayDetail();
    }

    function renderMovebar() {
        const bar = element('movebar');
        bar.replaceChildren();
        if (rangeSel) {
            bar.hidden = false;
            bar.append(node('span', `已选 ${rangeLabel(rangeSel)}（共${rangeDays(rangeSel)}天）：下方按餐编辑这一段，点任意日期退出。`, 'planning-line'));
            const actions = node('div', '', 'planning-actions');
            actions.append(button('退出选段', exitRangeMode));
            bar.append(actions);
            return;
        }
        if (rangePicking) {
            bar.hidden = false;
            bar.append(node('span', rangeAnchor
                ? `已选 ${rangeLabel({ start: rangeAnchor, end: rangeAnchor })}，点结束日期（同一天则只选一天）`
                : '选段编辑：点这一段的起始日期', 'planning-line'));
            const actions = node('div', '', 'planning-actions');
            actions.append(button('取消选段', exitRangeMode));
            bar.append(actions);
            return;
        }
        if (movingBlock === null) {
            bar.hidden = true;
            return;
        }
        const block = schedule.blocks.find(item => item.id === movingBlock);
        if (!block) {
            movingBlock = null;
            bar.hidden = true;
            return;
        }
        bar.hidden = false;
        bar.append(node('span', `正在移动「${foodName(block.food_id)}」（${block.start_date} 起 ${block.days} 天，同段搭配一起移动）：点击日历上的目标日期放下`, 'planning-line'));
        const actions = node('div', '', 'planning-actions');
        actions.append(button('取消移动', () => {
            movingBlock = null;
            renderMovebar();
            renderCalendar();
        }));
        bar.append(actions);
    }

    async function changeBlock(block, data) {
        try {
            const result = await api(`blocks/${block.id}`, 'PUT', data);
            applySchedule(result);
            toast('计划已更新');
        } catch (error) {
            message(`操作失败：${error.message}`, true);
        }
    }

    // ---------- 日历（苹果日历风格：日期数字 + 彩色圆点，详情点选后在下方展开） ----------

    function itemsForDate(day) {
        const blocks = schedule.blocks
            .filter(block => !block.live && day >= block.start_date && day <= addDays(block.start_date, block.days - 1))
            .map(block => ({
                kind: 'block', block,
                offset: Math.round((new Date(day + 'T00:00:00') - new Date(block.start_date + 'T00:00:00')) / 86400000)
            }));
        const rounds = (schedule.rounds || [])
            .filter(item => day >= item.start_date && day <= addDays(item.start_date, item.observe_days - 1))
            .map(item => ({
                kind: 'round', item,
                offset: Math.round((new Date(day + 'T00:00:00') - new Date(item.start_date + 'T00:00:00')) / 86400000)
            }));
        const pauses = schedule.pauses
            .filter(item => day >= item.start_date && day <= item.end_date)
            .map(pause => ({ kind: 'pause', pause }));
        const normals = viewMode === 'screening' ? [] : schedule.normals
            .filter(item => day >= item.start_date && day <= addDays(item.start_date, item.days - 1))
            .map(plan => ({ kind: 'normal', plan }));
        const history = (schedule.history || [])
            .filter(item => day >= item.start_date && day <= addDays(item.start_date, item.observe_days - 1))
            .map(item => ({ kind: 'history', item }));
        return [...rounds, ...blocks, ...pauses, ...normals, ...history];
    }

    function renderCalendar() {
        const container = element('calendar');
        container.replaceChildren();
        const today = schedule.today;
        if (!monthCursor) monthCursor = today.slice(0, 7);
        const [year, month] = monthCursor.split('-').map(Number);
        element('calendar-title').textContent = `${year}年${month}月`;
        const first = new Date(year, month - 1, 1);
        const offset = (first.getDay() + 6) % 7;
        const days = new Date(year, month, 0).getDate();
        weekdays.forEach(label => container.append(node('div', label, 'planning-wd')));
        for (let blank = 0; blank < offset; blank += 1) container.append(node('div', '', 'planning-cell blank'));
        for (let day = 1; day <= days; day += 1) {
            const pad = String(day).padStart(2, '0');
            const dateStr = `${monthCursor}-${pad}`;
            const cell = node('button', '', 'planning-cell');
            cell.type = 'button';
            if (dateStr === today) cell.classList.add('today');
            if (dateStr < today) cell.classList.add('past');
            if (selectedDay === dateStr) cell.classList.add('selected');
            if (rangeSel && dateStr >= rangeSel.start && dateStr <= rangeSel.end) cell.classList.add('range-in');
            if (dateStr === rangeSel?.start || dateStr === rangeSel?.end) cell.classList.add('range-edge');
            if (rangePicking && dateStr === rangeAnchor) cell.classList.add('range-edge');
            cell.append(node('span', String(day), 'planning-day'));
            const dots = node('span', '', 'planning-dots');
            itemsForDate(dateStr).slice(0, 3).forEach(item => {
                const dot = node('i', '', 'planning-dot');
                if (item.kind === 'round') dot.classList.add('round');
                else if (item.kind === 'block') dot.classList.add(paletteMap[item.block.food_id] || 'seg-0');
                else if (item.kind === 'pause') dot.classList.add('pause');
                else dot.classList.add('normal');
                dots.append(dot);
            });
            cell.append(dots);
            cell.addEventListener('click', () => {
                if (movingBlock !== null) {
                    moveBlockTo(dateStr);
                    return;
                }
                if (rangePicking) {
                    if (!rangeAnchor) {
                        rangeAnchor = dateStr;
                    } else {
                        const [start, end] = [rangeAnchor, dateStr].sort();
                        rangeSel = { start, end };
                        rangeAnchor = null;
                        rangePicking = false;
                    }
                    renderMovebar();
                    renderCalendar();
                    renderDayDetail();
                    return;
                }
                if (rangeSel) exitRangeMode();
                selectedDay = dateStr;
                renderCalendar();
                renderDayDetail();
            });
            container.append(cell);
        }
    }

    function weekdayLabel(dateStr) {
        const index = (new Date(dateStr + 'T00:00:00').getDay() + 6) % 7;
        return ['周一', '周二', '周三', '周四', '周五', '周六', '周日'][index];
    }

    // ---------- 当天详情：按餐分组的菜品编辑（单日 / 选段共用） ----------

    function normalFoodCandidates() {
        return (schedule.board_foods || []).filter(food => food.status === 'normal');
    }

    function untouchedFoodCandidates() {
        return (schedule.board_foods || []).filter(food => food.status === 'untouched');
    }

    // 计划段的份数展开成按餐映射：标量作用于该段全部餐次，按餐映射原样，不指定返回 null
    function portionMapOf(dish) {
        let value = dish.plannedPortions ?? null;
        if (value == null) return null;
        if (typeof value === 'string' && value.startsWith('{')) {
            try { value = JSON.parse(value); } catch (error) { return null; }
        }
        if (typeof value === 'object') return value;
        const map = {};
        dish.meals.forEach(meal => { map[meal] = value; });
        return map;
    }

    // 某天的菜品清单：排敏块/观察轮次/常规计划先按食物归并（同食物多段计划合成一条，
    // 餐次并集、份数按餐合并，编辑仍锚定首段），应用当日覆盖后再补「当日加菜」
    function dishesForDay(day) {
        const dishes = [];
        const hidden = [];
        const overrides = schedule.overrides?.[day] || {};
        const byFood = new Map();
        itemsForDate(day).forEach(entry => {
            let dish = null;
            if (entry.kind === 'round') {
                dish = {
                    foodId: entry.item.food_id,
                    name: entry.item.food_name || foodName(entry.item.food_id),
                    kind: 'screening', position: entry.offset + 1, observeDays: entry.item.observe_days,
                    meals: FoodMenu.mealsOf(entry.item.meal || 'lunch')
                };
            } else if (entry.kind === 'block') {
                dish = {
                    foodId: entry.block.food_id, name: foodName(entry.block.food_id),
                    kind: 'screening', position: entry.offset + 1, observeDays: entry.block.days,
                    blockId: entry.block.id, blockStart: entry.block.start_date, blockDays: entry.block.days,
                    meals: FoodMenu.mealsOf(entry.block.meal || 'lunch'),
                    screeningReplaceable: entry.offset === 0
                };
            } else if (entry.kind === 'normal') {
                dish = {
                    foodId: entry.plan.food_id, name: foodName(entry.plan.food_id),
                    kind: 'normal', planId: entry.plan.id,
                    meals: FoodMenu.mealsOf(entry.plan.meal),
                    plannedPortions: entry.plan.portions ?? null,
                    gramFood: (schedule.gram_foods || []).includes(entry.plan.food_id)
                };
            }
            if (!dish) return;
            const known = byFood.get(dish.foodId);
            if (known) {
                const picked = portionMapOf(dish);
                if (picked) Object.assign(known._portionMap, picked);
                known.meals = [...new Set([...known.meals, ...dish.meals])];
                return;
            }
            dish._portionMap = portionMapOf(dish) || {};
            byFood.set(dish.foodId, dish);
        });
        byFood.forEach(dish => {
            const values = dish.meals.map(meal => dish._portionMap[meal]).filter(value => value != null);
            dish.plannedPortions = !values.length ? null
                : (values.length === dish.meals.length && new Set(values).size === 1 ? values[0]
                    : Object.fromEntries(dish.meals
                        .filter(meal => dish._portionMap[meal] != null)
                        .map(meal => [meal, dish._portionMap[meal]])));
            delete dish._portionMap;
            const override = overrides[String(dish.foodId)];
            if (override === 'none') {
                hidden.push({ foodId: dish.foodId, name: dish.name });
                return;
            }
            if (override) {
                dish.meals = FoodMenu.mealsOf(override);
                dish.hasOverride = true;
                const overridePortions = schedule.override_portions?.[day]?.[String(dish.foodId)];
                if (overridePortions != null) dish.plannedPortions = overridePortions;
            }
            dishes.push(dish);
        });
        // 当日加菜：override 里当天不在任何计划中的食物
        Object.entries(overrides).forEach(([foodIdStr, meal]) => {
            const foodId = Number(foodIdStr);
            if (byFood.has(foodId) || meal === 'none') return;
            const name = foodName(foodId);
            if (name === '?') return;
            const extraPortions = schedule.override_portions?.[day]?.[String(foodId)];
            dishes.push({
                foodId, name, kind: 'extra', meals: FoodMenu.mealsOf(meal), hasOverride: true,
                plannedPortions: extraPortions ?? null
            });
        });
        return { dishes, hidden };
    }

    function panelOnChanged(result) {
        if (result && result.blocks) applySchedule(result);
        else reload();
    }

    function openDishPanelFor(dish, meal) {
        const day = rangeSel ? rangeSel.start : selectedDay;
        FoodMenu.openDishPanel({
            day, meal, dish,
            days: rangeSel ? rangeDays(rangeSel) : 1,
            segmentLabel: rangeSel ? rangeLabel(rangeSel) : '',
            replaceCandidates: normalFoodCandidates().filter(food => food.id !== dish.foodId),
            screeningSwapCandidates: untouchedFoodCandidates().filter(food => food.id !== dish.foodId),
            extraActions: dish.blockId ? blockExtraActions(dish) : [],
            onChanged: panelOnChanged
        });
    }

    // 排敏块的段级操作（移动/天数/删除）挂在面板附加区
    function blockExtraActions(dish) {
        const actions = [];
        if (dish.blockStart > schedule.today) {
            actions.push({
                label: '移动整段排敏',
                handler: () => {
                    FoodMenu.closePanel();
                    movingBlock = dish.blockId;
                    renderMovebar();
                    renderCalendar();
                    toast('已选中，点日历选目标日期；同段搭配的常规计划会一起移动');
                }
            });
            actions.push({
                label: `观察天数改为 ${Math.min(14, dish.blockDays + 1)} 天`,
                handler: () => { FoodMenu.closePanel(); changeBlock({ id: dish.blockId }, { days: Math.min(14, dish.blockDays + 1) }); }
            });
            if (dish.blockDays > 1) {
                actions.push({
                    label: `观察天数改为 ${dish.blockDays - 1} 天`,
                    handler: () => { FoodMenu.closePanel(); changeBlock({ id: dish.blockId }, { days: dish.blockDays - 1 }); }
                });
            }
        }
        actions.push({
            label: '删除排敏计划…', danger: true,
            handler: () => {
                FoodMenu.closePanel();
                blockDeleteDialog({ id: dish.blockId, food_id: dish.foodId, start_date: dish.blockStart, days: dish.blockDays });
            }
        });
        return actions;
    }

    function openAddFor(day, meal, lockedDays) {
        FoodMenu.openAddDialog({
            day, meal,
            days: lockedDays || 1,
            foods: normalFoodCandidates(),
            segmentLabel: lockedDays ? rangeLabel(rangeSel) : '',
            onChanged: panelOnChanged
        });
    }

    function config_meal_portion(dish, meal) {
        return FoodMenu.portionsFor(dish.plannedPortions, meal);
    }

    function mealRow(dish, meal, editable, coverage) {
        const row = node('div', '', 'planning-meal-row');
        const name = button(dish.name, () => editable && openDishPanelFor(dish, meal), 'planning-meal-name');
        if (!editable) name.disabled = true;
        row.append(name);
        if (dish.kind === 'screening') {
            row.append(node('span', `🧪 第${dish.position}/${dish.observeDays}天`, 'planning-meal-tag'));
        }
        const mealPortion = config_meal_portion(dish, meal);
        if (mealPortion) {
            row.append(node('span', `${mealPortion}${dish.gramFood ? 'g' : '份'}`, 'planning-meal-portion'));
        }
        if (coverage) row.append(node('span', coverage.text(dish), 'planning-meal-cover'));
        if (editable) {
            const more = button('⋯', () => openDishPanelFor(dish, meal), 'planning-meal-more');
            more.setAttribute('aria-label', `调整${dish.name}`);
            row.append(more);
        }
        return row;
    }

    function buildMealGrid({ day, dishes, editable, coverage }) {
        const wrap = node('div', '', 'planning-meal-grid');
        Object.entries(FoodMenu.MEALS).forEach(([meal, label]) => {
            const sec = node('div', '', 'planning-meal-sec');
            sec.append(node('div', label, 'planning-meal-title'));
            const rows = node('div', '', 'planning-meal-rows');
            const inMeal = dishes.filter(dish => dish.meals.includes(meal));
            inMeal.forEach(dish => rows.append(mealRow(dish, meal, editable, coverage)));
            if (editable) {
                // 加菜入口常驻列底：有菜的列用紧凑小按钮，空列保持完整文案
                const add = button(inMeal.length ? '＋' : '＋ 加一道',
                    () => openAddFor(day, meal, coverage ? rangeDays(rangeSel) : 1),
                    'planning-meal-add' + (inMeal.length ? ' mini' : ''));
                add.setAttribute('aria-label', `往${label.slice(2).trim()}加一道`);
                rows.append(add);
            } else if (!inMeal.length) {
                rows.append(node('p', '空', 'planning-meal-empty'));
            }
            sec.append(rows);
            wrap.append(sec);
        });
        return wrap;
    }

    function appendHiddenRow(container, hidden, day) {
        if (!hidden.length) return;
        const row = node('div', '', 'planning-hidden-row');
        row.append(node('span', '这天不吃：', 'planning-hidden-label'));
        hidden.forEach(item => {
            const restore = button(`${item.name} ↺`, () => {
                actAndReload(() => api('menu-override', 'POST', { date: day, food_id: item.foodId, meal: 'default' }));
            }, 'planning-hidden-chip');
            row.append(restore);
        });
        container.append(row);
    }

    function renderSegmentDetail(container) {
        const total = rangeDays(rangeSel);
        const head = node('div', '', 'planning-day-head');
        head.append(node('strong', `${rangeLabel(rangeSel)} · 共${total}天`, 'planning-day-title'));
        container.append(head);
        container.append(node('p', '按餐编辑这一段：改动只作用于所选日期，长期计划不变；行上角标显示覆盖情况。', 'planning-hint'));
        const inPause = [...Array(total).keys()].some(offset => {
            const day = addDays(rangeSel.start, offset);
            return schedule.pauses.some(item => day >= item.start_date && day <= item.end_date);
        });
        if (inPause) container.append(node('p', '⏸ 这段里有暂停段：新食物排敏自动绕开。', 'planning-hint'));
        const count = new Map();
        const dishBy = new Map();
        for (let offset = 0; offset < total; offset += 1) {
            const day = addDays(rangeSel.start, offset);
            dishesForDay(day).dishes.forEach(dish => {
                if (!dishBy.has(dish.foodId)) dishBy.set(dish.foodId, { ...dish, mealSet: new Set() });
                const union = dishBy.get(dish.foodId);
                dish.meals.forEach(meal => union.mealSet.add(meal));
                count.set(dish.foodId, (count.get(dish.foodId) || 0) + 1);
            });
        }
        const dishes = [...dishBy.values()].map(dish => ({ ...dish, meals: [...dish.mealSet] }));
        const coverage = {
            text: dish => count.get(dish.foodId) >= total ? '每天' : `${count.get(dish.foodId)}天`
        };
        container.append(buildMealGrid({ day: rangeSel.start, dishes, editable: rangeSel.start >= schedule.today, coverage }));
    }

    function renderDayDetail() {
        const container = element('day');
        if (!container) return;
        container.replaceChildren();
        if (rangeSel) {
            renderSegmentDetail(container);
            return;
        }
        if (!selectedDay) {
            container.append(node('p', '点上面的日期，查看当天的排敏安排。', 'planning-hint'));
            return;
        }
        const future = selectedDay > schedule.today;
        const editable = selectedDay >= schedule.today;
        const head = node('div', '', 'planning-day-head');
        head.append(node('strong', `${Number(selectedDay.slice(8))}日 · ${weekdayLabel(selectedDay)}${selectedDay === schedule.today ? ' · 今天' : ''}`, 'planning-day-title'));
        container.append(head);
        // 非餐条目：暂停段、历史轮次（不进四餐格）
        itemsForDate(selectedDay).forEach(item => {
            const row = node('div', '', 'planning-day-row');
            const dot = node('span', '', 'planning-agenda-dot');
            let text = '';
            if (item.kind === 'history') {
                dot.classList.add(item.item.status === 'normal' ? 'done-normal' : 'done-allergic');
                // 没排敏、直接记为正常的只在记的那天出现：不写成「排敏已通过」
                text = item.item.direct
                    ? `${item.item.food_name} · 未排敏，直接记为正常（${item.item.start_date.slice(5).replace('-', '/')}）`
                    : `${item.item.food_name} · 排敏${item.item.status === 'normal' ? '已通过' : '过敏'}（${item.item.start_date.slice(5).replace('-', '/')} 起）`;
            } else if (item.kind === 'pause') {
                dot.classList.add('pause');
                text = `⏸ 暂停排敏${item.pause.reason ? ` · ${item.pause.reason}` : ''}`;
            } else if (item.kind === 'block' && item.block.stale) {
                dot.classList.add(paletteMap[item.block.food_id] || 'seg-0');
                text = `${foodName(item.block.food_id)} · 已失效`;
            } else {
                return; // 正常菜品进四餐格
            }
            row.append(dot);
            row.append(node('span', text, 'planning-day-text'));
            const actions = node('div', '', 'planning-day-actions');
            if (item.kind === 'pause') {
                actions.append(button('修改', () => editPauseDialog(item.pause)));
                actions.append(button('删除', () => pauseDeleteDialog(item.pause)));
            }
            if (actions.children.length) row.append(actions);
            container.append(row);
        });
        // 四餐格 + 这天不吃
        const { dishes, hidden } = dishesForDay(selectedDay);
        container.append(buildMealGrid({ day: selectedDay, dishes, editable, coverage: null }));
        if (editable) appendHiddenRow(container, hidden, selectedDay);
        if (editable) {
            // 暂停段内不排新食物，但正常食物的常规计划照常可安排（含今天）
            const inPause = schedule.pauses.some(item => selectedDay >= item.start_date && selectedDay <= item.end_date);
            if (inPause) container.append(node('p', '⏸ 这天在暂停段内：新食物排敏自动绕开，可以安排正常食物的常规计划。', 'planning-hint'));
            const addRow = node('div', '', 'planning-day-add');
            addRow.append(button('＋ 插入排敏（新食物）', () => insertDialog(selectedDay)));
            addRow.append(button('＋ 常规计划（正常食物）', () => normalDialog(selectedDay)));
            if (future) {
                addRow.append(button('⏸ 划暂停段', () => pauseDialog(selectedDay)));
                addRow.append(button('⇄ 从这天起重排', () => run(
                    `把未来的排期从 ${selectedDay} 起重新排开？会自动避开暂停段和进行中的观察。`,
                    () => api('schedule/repack', 'POST', { start_date: selectedDay })
                )));
            }
            container.append(addRow);
        }
    }

    async function moveBlockTo(dateStr) {
        const block = schedule.blocks.find(item => item.id === movingBlock);
        if (!block) {
            movingBlock = null;
            renderMovebar();
            return;
        }
        if (dateStr <= schedule.today) {
            message('计划只能移动到今天之后', true);
            return;
        }
        try {
            const result = await api(`blocks/${block.id}`, 'PUT', { start_date: dateStr });
            applySchedule(result);
            movingBlock = null;
            selectedDay = dateStr;
            renderCalendar();
            renderDayDetail();
            renderMovebar();
            const hint = conflictHint(schedule.conflicts);
            toast(hint ? `已移动（${hint}）` : '已移动');
        } catch (error) {
            message(`移动失败：${error.message}`, true);
        }
    }

    // ---------- 排期一览（日历的完整文字版） ----------
    const mealTag = meal => (meal === 'dinner' ? '(下午)' : meal === 'lunch' ? '(上午)'
        : meal === 'breakfast' ? '(早)' : meal === 'snack' ? '(茶)' : '');

    function dateRange(start, days) {
        const end = addDays(start, days - 1);
        const short = value => value.slice(5).replace('-', '/');
        return days <= 1 ? short(start) : `${short(start)}–${short(end)}`;
    }

    function renderAgenda() {
        const container = element('agenda');
        if (!container) return;
        container.replaceChildren();
        const rows = [];
        const dayDiff = (first, second) =>
            Math.round((new Date(first + 'T00:00:00') - new Date(second + 'T00:00:00')) / 86400000);
        // 进行中的观察轮次也作为合并宿主：排敏开始观察后，同日期段的常规计划照样并入观察行
        const roundRows = [];
        (schedule.rounds || []).forEach(item => {
            // 已开始的排敏由观察行代表，不再重复画排期块；实际晚于计划时标注
            const block = schedule.blocks.find(entry => entry.live && entry.food_id === item.food_id);
            roundRows.push({
                sort: item.start_date, days: item.observe_days, item,
                delay: block ? dayDiff(item.start_date, block.start_date) : 0,
                merged: []
            });
        });
        // 常规计划与排期块/观察轮次日期段重叠时合并进对应行展示：排敏食物在前并加底色标记
        const blockRows = [];
        schedule.blocks.filter(block => !block.live).forEach(block => {
            blockRows.push({
                sort: block.start_date, days: block.days, block,
                color: paletteMap[block.food_id] || 'seg-0',
                // 选了「严苛排敏」的同科已通过食物标出来（纯新本来就严苛，不标）
                suffix: `${block.stale ? ' · 已失效' : ''}${block.strict && block.family_passed ? ' · 严苛' : ''}`,
                merged: []
            });
        });
        // 暂停段也作为合并宿主：暂停期间正常食物照常吃，重叠的常规计划并进暂停行
        const pauseRows = [];
        schedule.pauses.forEach(pause => {
            const days = Math.round((new Date(pause.end_date) - new Date(pause.start_date)) / 86400000) + 1;
            pauseRows.push({ sort: pause.start_date, end: pause.end_date, days, pause, merged: [] });
        });
        // 仅排敏视图下常规计划不参与合并、不单独成行
        if (viewMode !== 'screening') schedule.normals.forEach(plan => {
            // 常规计划可能与多个排敏段重叠（如跨两段的连续主食计划），重叠的行各自并入展示
            const planEnd = addDays(plan.start_date, plan.days - 1);
            const hosts = [...blockRows, ...roundRows, ...pauseRows].filter(row => {
                const rowEnd = row.end || addDays(row.sort, row.days - 1);
                return plan.start_date <= rowEnd && row.sort <= planEnd;
            });
            if (hosts.length) hosts.forEach(host => host.merged.push(plan));
            else rows.push({
                sort: plan.start_date, end: planEnd, color: 'normal',
                text: `${dateRange(plan.start_date, plan.days)} ${foodName(plan.food_id)} · 常规计划`,
                del: { path: `normals/${plan.id}`, confirm: `删除「${foodName(plan.food_id)}」的常规计划？` }
            });
        });
        roundRows.forEach(row => {
            const suffix = ` · 排敏观察中${row.delay > 0 ? ` · 比计划晚${row.delay}天` : ''}`;
            rows.push(row.merged.length ? {
                sort: row.sort, end: addDays(row.sort, row.days - 1), color: 'round',
                rangeText: dateRange(row.sort, row.days), suffix,
                parts: [{ name: row.item.food_name + mealTag(row.item.meal), mark: true },
                        ...row.merged.map(plan => ({ name: foodName(plan.food_id) }))],
                text: `${dateRange(row.sort, row.days)} ${row.item.food_name}${mealTag(row.item.meal)}${suffix}`,
                edit: { type: 'round', item: row.item }
            } : {
                sort: row.sort, end: addDays(row.sort, row.days - 1), color: 'round',
                text: `${dateRange(row.sort, row.days)} ${row.item.food_name}${mealTag(row.item.meal)}${suffix}`,
                edit: { type: 'round', item: row.item }
            });
        });
        blockRows.forEach(row => {
            const label = row.merged.length
                ? [foodName(row.block.food_id), ...row.merged.map(plan => foodName(plan.food_id))].join('/')
                : `${foodName(row.block.food_id)} · 观察${row.block.days}天`;
            rows.push({
                sort: row.sort, end: addDays(row.sort, row.days - 1), color: row.color, label,
                rangeText: dateRange(row.sort, row.days), suffix: row.suffix,
                parts: row.merged.length
                    ? [{ name: foodName(row.block.food_id) + mealTag(row.block.meal), mark: true },
                       ...row.merged.map(plan => ({ name: foodName(plan.food_id) }))]
                    : null,
                text: `${dateRange(row.sort, row.days)} ${foodName(row.block.food_id)}${mealTag(row.block.meal)} · 观察${row.block.days}天${row.suffix}`,
                edit: row.block.stale ? null : { type: 'block', block: row.block },
                del: { block: row.block }
            });
        });
        pauseRows.forEach(row => {
            const base = `${dateRange(row.pause.start_date, row.days)} ⏸ 暂停排敏${row.pause.reason ? ` · ${row.pause.reason}` : ''}`;
            rows.push({
                sort: row.sort, end: row.end, color: 'pause',
                text: row.merged.length
                    ? `${base} ${row.merged.map(plan => foodName(plan.food_id)).join('/')}`
                    : base,
                edit: { type: 'pause', pause: row.pause },
                del: { path: `pauses/${row.pause.id}`, confirm: '删除这个暂停段？', pause: row.pause }
            });
        });
        (schedule.history || []).forEach(item => {
            rows.push({
                sort: item.start_date, end: addDays(item.start_date, item.observe_days - 1),
                color: item.status === 'normal' ? 'done-normal' : 'done-allergic',
                // 直接记为正常（没排敏）的只占记的那一天，不写成「排敏已通过」
                text: `${dateRange(item.start_date, item.observe_days)} ${item.food_name} · ${
                    item.direct ? '直接记为正常（未排敏）' : `排敏${item.status === 'normal' ? '已通过' : '过敏'}`}`
            });
        });
        rows.sort((first, second) => first.sort.localeCompare(second.sort));
        // 与上方月历联动：只展示和当前查看月份有日期重叠的行
        const viewMonth = monthCursor || schedule.today.slice(0, 7);
        const [year, month] = viewMonth.split('-').map(Number);
        const monthStart = `${viewMonth}-01`;
        const nextMonth = month === 12 ? `${year + 1}-01` : `${year}-${String(month + 1).padStart(2, '0')}`;
        const monthEnd = addDays(`${nextMonth}-01`, -1);
        const monthRows = rows.filter(row => row.sort <= monthEnd && row.end >= monthStart);
        const title = element('agenda-title');
        if (title) title.textContent = `排期一览 · ${year}年${month}月`;
        if (!monthRows.length) {
            container.append(node('p', `${year}年${month}月 没有排期。切到其他月份，或点上方日历翻页。`, 'planning-hint'));
            return;
        }
        // 结束日期早于今天的行默认收起，让看板聚焦正在观察与未来的排期
        const pastRows = monthRows.filter(row => row.end < schedule.today);
        const currentRows = monthRows.filter(row => row.end >= schedule.today);
        const appendRow = (row, target) => {
            const line = node('div', '', 'planning-agenda-row');
            line.append(node('span', '', 'planning-agenda-dot ' + row.color));
            const labelText = row.parts
                ? `${row.rangeText} ${[row.parts[0].name, ...row.parts.slice(1).map(part => part.name)].join('/')}${row.suffix || ''}`
                : row.text;
            const textSpan = node('span', '', 'planning-agenda-text');
            if (row.parts) {
                textSpan.append(document.createTextNode(`${row.rangeText} `));
                row.parts.forEach((part, index) => {
                    if (index) textSpan.append(document.createTextNode('/'));
                    if (part.mark) textSpan.append(node('span', part.name, 'planning-agenda-mark'));
                    else textSpan.append(document.createTextNode(part.name));
                });
                if (row.suffix) textSpan.append(document.createTextNode(row.suffix));
            } else {
                textSpan.textContent = row.text;
            }
            line.append(textSpan);
            if (row.edit) {
                const edit = node('button', '改', 'planning-agenda-edit');
                edit.type = 'button';
                edit.setAttribute('aria-label', `修改日期段：${labelText}`);
                edit.addEventListener('click', () => {
                    if (row.edit.type === 'round') editRoundDialog(row.edit.item);
                    else if (row.edit.type === 'pause') editPauseDialog(row.edit.pause);
                    else editBlockDialog(row.edit.block);
                });
                line.append(edit);
            }
            if (row.del) {
                const del = node('button', '✕', 'planning-agenda-del');
                del.type = 'button';
                del.setAttribute('aria-label', `删除：${labelText}`);
                del.addEventListener('click', () =>
                    row.del.pause ? pauseDeleteDialog(row.del.pause)
                        : row.del.block ? blockDeleteDialog(row.del.block)
                        : run(row.del.confirm, () => api(row.del.path, 'DELETE')));
                line.append(del);
            }
            target.append(line);
        };
        if (pastRows.length) {
            const details = document.createElement('details');
            details.className = 'planning-agenda-past';
            details.open = agendaPastExpanded;
            details.addEventListener('toggle', () => { agendaPastExpanded = details.open; });
            const summary = document.createElement('summary');
            summary.textContent = `今日之前的排期（${pastRows.length} 条）`;
            details.append(summary);
            pastRows.forEach(row => appendRow(row, details));
            container.append(details);
        }
        currentRows.forEach(row => appendRow(row, container));
    }

    function addDays(value, count) {
        const date = new Date(value + 'T00:00:00');
        date.setDate(date.getDate() + count);
        return iso(date);
    }

    // 天数步进器（弹窗内复用）：format 自定义文案，默认排敏观察；onChange 可选，值变化时回调
    function daysStepper(state, min, max, format = days => `观察${days}天`, onChange = null) {
        const row = node('div', '', 'planning-queue-days planning-queue-days-dialog');
        const minus = button('－', () => {
            state.days = Math.max(min, state.days - 1);
            value.textContent = format(state.days);
            if (onChange) onChange(state.days);
        });
        const value = node('span', format(state.days), 'planning-queue-days-value');
        const plus = button('＋', () => {
            state.days = Math.min(max, state.days + 1);
            value.textContent = format(state.days);
            if (onChange) onChange(state.days);
        });
        row.append(minus, value, plus);
        return row;
    }

    function editRoundDialog(item) {
        const body = node('div', '', 'planning-dialog-body');
        body.append(node('p', `「${item.food_name}」已于 ${item.start_date.slice(5).replace('-', '/')} 开始，开始日期不可改，可延长或缩短搭配天数（不能少于已吃天数）。`, 'planning-hint'));
        const state = { days: item.observe_days };
        const daysLabel = node('label', `搭配天数（当前 ${item.observe_days} 天）`);
        daysLabel.append(daysStepper(state, 1, 14, days => `搭配${days}天`));
        body.append(daysLabel);
        body.append(node('p', '与观察同起同止的常规计划（如搭配的牛肉）会一起调整；跨多段的连续计划（如米粉）不受影响。缩短后空出的日期可用「从这天起重排」收拢。', 'planning-hint'));
        const actions = node('div', '', 'planning-actions');
        actions.append(button('取消', closeDialog));
        actions.append(button('保存', async () => {
            if (state.days === item.observe_days) {
                closeDialog();
                return;
            }
            try {
                const result = await api(`rounds/${item.id}`, 'PUT', { observe_days: state.days });
                applySchedule(result);
                closeDialog();
                const hint = conflictHint(result.conflicts);
                toast(hint ? `搭配天数已调整（${hint}）`
                    : `「${item.food_name}」搭配已调整为 ${state.days} 天`);
            } catch (error) {
                message(`保存失败：${error.message}`, true);
            }
        }, 'planning-btn primary'));
        body.append(actions);
        openDialog(`修改搭配 · ${item.food_name}`, body);
    }

    function editBlockDialog(block) {
        const body = node('div', '', 'planning-dialog-body');
        const startLabel = node('label', '开始日期');
        const start = node('input', '', 'form-input');
        start.type = 'date';
        start.value = block.start_date;
        start.min = addDays(schedule.today, 1);
        startLabel.append(start);
        body.append(startLabel);
        const state = { days: block.days, meal: block.meal || 'lunch', strict: !!block.strict };
        const daysLabel = node('label', '观察天数（1–14 天）');
        daysLabel.append(daysStepper(state, 1, 14));
        body.append(daysLabel);
        const mealLabel = node('label', '哪一顿吃');
        const mealGroup = node('div', '', 'planning-chip-group');
        Object.entries(window.MealConfig?.labels || { lunch: '上午餐', dinner: '下午餐' }).forEach(([value, label]) => {
            const chip = button(label, () => {
                state.meal = value;
                [...mealGroup.children].forEach(child => child.classList.remove('active'));
                chip.classList.add('active');
            }, 'planning-chip' + (state.meal === value ? ' active' : ''));
            mealGroup.append(chip);
        });
        mealLabel.append(mealGroup);
        body.append(mealLabel);
        // 排敏方式：同科已通过的食物由家长选严苛（按纯新）还是并行，随时能改；纯新本来就严苛，不出现
        if (block.family_passed) {
            const modeLabel = node('label', '排敏方式');
            modeLabel.append(screeningModeChips(state.strict, value => { state.strict = value; }));
            body.append(modeLabel, node('p', SCREENING_MODE_HINT, 'planning-hint'));
        }
        const actions = node('div', '', 'planning-actions');
        actions.append(button('取消', closeDialog));
        actions.append(button('保存', async () => {
            if (!start.value) {
                message('请选择开始日期', true);
                return;
            }
            const data = { start_date: start.value, days: state.days, meal: state.meal };
            const modeChanged = block.family_passed && state.strict !== !!block.strict;
            if (block.family_passed) data.strict = state.strict;
            if (data.start_date === block.start_date && data.days === block.days && !modeChanged) {
                closeDialog();
                return;
            }
            try {
                const result = await api(`blocks/${block.id}`, 'PUT', data);
                applySchedule(result);
                closeDialog();
                const moved = data.start_date !== block.start_date;
                const hint = conflictHint(result.conflicts);
                const name = foodName(block.food_id);
                const done = modeChanged ? `「${name}」已改为${state.strict ? '严苛' : '并行'}排敏`
                    : (moved ? `「${name}」已改到 ${start.value.slice(5).replace('-', '/')}` : `「${name}」排期已修改`);
                toast(hint ? `${done}（${hint}）` : done);
            } catch (error) {
                message(`保存失败：${error.message}`, true);
            }
        }, 'planning-btn primary'));
        body.append(actions);
        openDialog(`修改排期 · ${foodName(block.food_id)}`, body);
    }

    // ---------- 插入排敏：任意日期插入新食物，冲突时选顺延或保持重叠 ----------

    async function insertDialog(dateStr) {
        let board;
        try {
            board = await api('board');
        } catch (error) {
            message(`加载食物失败：${error.message}`, true);
            return;
        }
        const scheduledFoods = new Set(
            schedule.blocks.filter(block => !block.stale).map(block => block.food_id));
        const candidates = board.foods.filter(food =>
            food.status === 'untouched' && !scheduledFoods.has(food.id));
        if (!candidates.length) {
            message('没有可插入的未排敏食物（已在排期里的可用排期一览的「改」调整日期）。', true);
            return;
        }
        const body = node('div', '', 'planning-dialog-body');
        // offset：「从次日开始」每点一次往后挪一天（避开「同一天第一次吃」的搭配问题）；
        // strict：排敏方式，同科已通过的食物由家长选（预选这种食物上次选的，没选过=并行）
        const state = { food: null, days: board.settings?.observe_days_default || 3, strategy: 'defer', offset: 0, strict: false };
        // 按并行排敏对待的食物（后端 family_passed 且没选严苛）：可以和其他新食物一起排敏，观察窗重叠不算冲突
        const passedIds = new Set(board.foods.filter(parallelFood).map(food => food.id));

        body.append(node('h3', '选择食物（未排敏）', 'planning-group-title'));
        const search = node('input', '', 'form-input');
        search.type = 'search';
        search.placeholder = '搜索食物或品类';
        search.addEventListener('input', () => renderFoods());
        search.addEventListener('keydown', event => {
            if (event.key !== 'Enter') return;
            const first = matchedFoods()[0];
            if (!first) return;
            event.preventDefault();
            pick(first);
        });
        body.append(search);
        const foodList = node('div', '', 'planning-queue-picker-list');
        body.append(foodList);

        const daysLabel = node('label', '观察天数');
        const daysRow = node('div', '', 'planning-queue-days planning-queue-days-dialog');
        const daysValue = node('span', '', 'planning-queue-days-value');
        daysRow.append(
            button('－', () => { state.days = Math.max(1, state.days - 1); syncDays(); }),
            daysValue,
            button('＋', () => { state.days = Math.min(14, state.days + 1); syncDays(); }));
        daysLabel.append(daysRow);
        body.append(daysLabel);

        const mealLabel = node('label', '哪一顿吃');
        const mealGroup = node('div', '', 'planning-chip-group');
        const chosenMeal = { meal: window.MealConfig?.keys?.[0] || 'lunch' };
        Object.entries(window.MealConfig?.labels || { lunch: '上午餐', dinner: '下午餐' }).forEach(([value, label]) => {
            const chip = button(label, () => {
                chosenMeal.meal = value;
                [...mealGroup.children].forEach(child => child.classList.remove('active'));
                chip.classList.add('active');
            }, 'planning-chip' + (value === chosenMeal.meal ? ' active' : ''));
            mealGroup.append(chip);
        });
        mealLabel.append(mealGroup);
        body.append(mealLabel);

        // 排敏方式：只对同科已通过的食物出现（纯新本来就严苛）
        const modeLabel = node('label', '排敏方式');
        const modeGroup = node('div', '', 'planning-chip-group');
        const modeHint = node('p', SCREENING_MODE_HINT, 'planning-hint');
        modeLabel.append(modeGroup);
        body.append(modeLabel, modeHint);

        const preview = node('p', '', 'planning-hint');
        const strategyGroup = node('div', '', 'planning-chip-group');
        body.append(preview, strategyGroup);

        function adjustedStart() {
            let start = addDays(dateStr, state.offset);
            let hit = true;
            while (hit) {
                hit = false;
                for (const pause of schedule.pauses) {
                    if (start <= pause.end_date && addDays(start, state.days - 1) >= pause.start_date) {
                        start = addDays(pause.end_date, 1);
                        hit = true;
                    }
                }
            }
            return start;
        }

        // 与新排期观察窗重叠的现有排敏：要严苛排敏的算冲突（得选顺延还是保持重叠）；
        // 同科已通过的可与其他新食物同期排敏，只作提示。
        // 同起：这一天也第一次吃的新食物，分纯新 / 半新（同一天第一次吃的新食物最多两种，纯新最多一种）
        function overlapsFor(start) {
            const end = addDays(start, state.days - 1);
            const strict = [];
            const together = [];
            const startPure = [];
            const startHalf = [];
            const add = (foodId, label) => (passedIds.has(foodId) ? together : strict).push(label);
            const addStart = (foodId, label) => (passedIds.has(foodId) ? startHalf : startPure).push(label);
            schedule.blocks.forEach(block => {
                if (block.live || block.stale) return;
                if (block.start_date === start) addStart(block.food_id, foodName(block.food_id));
                if (block.start_date <= end && addDays(block.start_date, block.days - 1) >= start) {
                    add(block.food_id, foodName(block.food_id));
                }
            });
            (schedule.rounds || []).forEach(round => {
                if (round.start_date === start) addStart(round.food_id, round.food_name);
                const roundEnd = addDays(round.start_date, round.observe_days - 1);
                if (round.start_date <= end && roundEnd >= start) add(round.food_id, `${round.food_name}（观察中）`);
            });
            return { strict: [...new Set(strict)], together: [...new Set(together)],
                startPure: [...new Set(startPure)], startHalf: [...new Set(startHalf)] };
        }

        function refreshPreview() {
            const start = adjustedStart();
            const { strict, together, startPure, startHalf } = overlapsFor(start);
            const dayLabel = `${Number(start.slice(5, 7))}月${Number(start.slice(8))}日`;
            // 排敏方式只对同科已通过的食物可选：并行的与谁重叠都能同期排敏，不用选处理方式（原来的半新规则）；
            // 选了严苛的按纯新对待
            const selectable = !!state.food && !!state.food.family_passed;
            const passed = selectable && !state.strict;
            const chosenStrict = selectable && state.strict;
            modeLabel.hidden = modeHint.hidden = !selectable;
            modeGroup.replaceChildren(screeningModeChips(state.strict, value => {
                state.strict = value;
                // 换了排敏方式，重叠处理回到默认的「现有排敏顺延」
                state.strategy = 'defer';
                refreshPreview();
            }));
            // 搭配规则：同一天第一次吃的新食物最多两种（纯新最多一种）。这一天名额满了就不合适
            const already = [...startPure, ...startHalf];
            const clash = !!state.food && Math.max(0, 2 - Math.min(startPure.length, 1) - startHalf.length) === 0;
            const clashNote = `；这天第一次吃的新食物已有 ${already.length} 种（${already.join('、')}），再加「${state.food ? state.food.name : ''}」就超过两种`;
            let text = `从${dayLabel}开始` + (start !== addDays(dateStr, state.offset) ? '（已避开暂停段）' : '');
            if (passed) {
                const others = [...strict, ...together];
                text += others.length ? `，与 ${others.join('、')} 同期排敏（并行排敏，不挤占现有排敏）` : '';
                text += clash ? clashNote : (others.length ? '' : '（同科已通过，可与其他新食物同期排敏）');
            } else if (chosenStrict) {
                // 同科已通过、家长选了严苛排敏：按纯新对待
                text += strict.length ? `，按严苛排敏，与 ${strict.join('、')} 的观察期重叠` : '，按严苛排敏，独占观察期';
                if (together.length) text += `（与 ${together.join('、')} 同期的不算冲突）`;
                text += clash ? clashNote : '';
            } else if (strict.length) {
                text += `，与 ${strict.join('、')} 的观察期重叠` + (clash ? clashNote : '');
            } else if (together.length) {
                text += `，与 ${together.join('、')} 同期（同科已通过，不算冲突）` + (clash ? clashNote : '');
            } else {
                text += clash ? clashNote.replace(/^；/, '，') : '';
            }
            preview.textContent = text;
            strategyGroup.replaceChildren();
            // 同一天第一次吃太多的：可以改成从次日开始。纯新（和选了严苛的同科已通过食物）撞上别的纯新观察窗时，
            // 仍以顺延/保持重叠为主（提示里带上搭配问题）；并行的与纯新重叠本来就是允许的，不受它影响
            const stagger = clash && (passed || !strict.length);
            strategyGroup.hidden = stagger ? false : (passed || !strict.length);
            if (stagger) {
                const next = addDays(start, 1);
                [['next', `从${Number(next.slice(5, 7))}月${Number(next.slice(8))}日开始`], ['overlap', '保持同一天']].forEach(([value, label]) => {
                    const option = button(label, () => {
                        if (value === 'next') {
                            state.offset += 1;
                            refreshPreview();
                            return;
                        }
                        state.strategy = value;
                        [...strategyGroup.children].forEach(child => child.classList.remove('active'));
                        option.classList.add('active');
                    }, 'planning-chip');
                    if (state.strategy === value) option.classList.add('active');
                    strategyGroup.append(option);
                });
            } else if (!passed && strict.length) {
                [['defer', '现有排敏顺延'], ['overlap', '保持重叠，稍后自行调整']].forEach(([value, label]) => {
                    const option = button(label, () => {
                        state.strategy = value;
                        [...strategyGroup.children].forEach(child => child.classList.remove('active'));
                        option.classList.add('active');
                    }, 'planning-chip');
                    if (state.strategy === value) option.classList.add('active');
                    strategyGroup.append(option);
                });
            }
        }

        function syncDays() {
            daysValue.textContent = `观察${state.days}天`;
            refreshPreview();
        }

        // 插入排敏是找一种没吃过的新食物，只能靠搜索——候选里「吃过的」几乎是空的，
        // 所以不像记录弹窗「＋加一个」那样默认列「最近吃过」
        function matchedFoods() {
            const query = (search.value || '').trim().toLocaleLowerCase();
            if (!query) return [];
            return candidates.filter(food =>
                `${food.name} ${food.family || food.category_name || ''}`.toLocaleLowerCase().includes(query));
        }

        function pick(food) {
            // 换了食物，上一种食物的「保持重叠」不带过来，回到默认的「现有排敏顺延」
            if (!state.food || state.food.id !== food.id) state.strategy = 'defer';
            state.food = food;
            // 预选这种食物上次选的排敏方式（没选过=并行）
            state.strict = !!food.strict_screening;
            renderFoods();
            refreshPreview();
            releaseSearch();
        }

        // 搜索框还聚焦着（手机键盘还弹着）就把焦点挪到选中的食物上：键盘不收走会挡住下面的选项和底部按钮
        function releaseSearch() {
            if (document.activeElement === search) foodList.querySelector('.planning-chip.active')?.focus({ preventScroll: true });
        }

        function foodChip(food) {
            const option = button(`${food.category_emoji || '🍚'} ${food.name}`, () => pick(food), 'planning-chip');
            // 💩 紧跟食物名；⚠️/队列中是状态后缀，排在它后面
            window.FoodBadge?.attach(option, food);
            option.append((food.is_high_allergen ? ' ⚠️' : '') + (food.in_queue ? ' · 队列中' : '')
                + (food.family_passed ? (food.strict_screening ? ' · 严苛排敏' : ' · 可同期') : ''));
            if (state.food && state.food.id === food.id) option.classList.add('active');
            return option;
        }

        function renderFoods() {
            foodList.replaceChildren();
            const query = (search.value || '').trim().toLocaleLowerCase();
            const matched = matchedFoods();
            // 已选的食物不在当前结果里（比如换了搜索词）就钉在顶部，保证看得到选了什么
            const pinned = state.food && !matched.includes(state.food) ? state.food : null;
            if (pinned) {
                foodList.append(node('h3', '已选', 'planning-group-title'));
                const group = node('div', '', 'planning-chip-group');
                group.append(foodChip(pinned));
                foodList.append(group);
            }
            if (!matched.length) {
                foodList.append(node('p', query ? '没有匹配的未排敏食物，可到辅食库添加。'
                    : (pinned ? '输入名称搜索可以更换。' : '输入名称搜索要插入排敏的食物。'), 'planning-hint'));
                return;
            }
            if (pinned) foodList.append(node('h3', '搜索结果', 'planning-group-title'));
            const group = node('div', '', 'planning-chip-group');
            matched.forEach(food => group.append(foodChip(food)));
            foodList.append(group);
        }

        const footer = node('div', '', 'planning-actions');
        footer.append(button('取消', closeDialog));
        footer.append(button('插入排敏', async () => {
            if (!state.food) {
                message('请先选择食物', true);
                return;
            }
            // 重叠处理方式原样发给服务端：严苛的按它顺延/保持；并行的不让现有排敏顺延，
            // 没明确选「保持同一天」时由服务端避开名额已满的日子
            const data = {
                food_id: state.food.id,
                start_date: adjustedStart(),
                days: state.days,
                strategy: state.strategy,
                meal: chosenMeal.meal
            };
            if (state.food.family_passed) data.strict = state.strict;
            try {
                const result = await api('blocks/insert', 'POST', data);
                applySchedule(result);
                closeDialog();
                const hint = conflictHint(result.conflicts);
                const mode = state.strict && state.food.family_passed ? '（严苛排敏）' : '';
                toast(`已插入排敏：${state.food.name}${mode}${hint ? `（${hint}）` : ''}`);
            } catch (error) {
                message(`插入失败：${error.message}`, true);
            }
        }, 'planning-btn primary'));
        body.append(footer);
        openDialog('插入排敏', body);
        renderFoods();
        syncDays();
    }

    function pauseDialog(dateStr) {
        const body = node('div', '', 'planning-dialog-body');
        // 疫苗日：自动暂停所选日期的前后各 3 天
        let vaccine = false;
        const toggle = button('', () => {
            vaccine = !vaccine;
            toggle.classList.toggle('active', vaccine);
            toggle.setAttribute('aria-pressed', String(vaccine));
            applyVaccine();
        }, 'planning-toggle');
        toggle.setAttribute('aria-pressed', 'false');
        toggle.append(node('span', '💉 疫苗日', 'planning-toggle-label'));
        toggle.append(node('span', '前后3天自动暂停', 'planning-toggle-note'));
        const startLabel = node('label', '开始日期');
        const start = node('input', '', 'form-input');
        start.type = 'date';
        start.value = dateStr;
        startLabel.append(start);
        const endLabel = node('label', '结束日期');
        const end = node('input', '', 'form-input');
        end.type = 'date';
        end.value = dateStr;
        endLabel.append(end);
        const reasonLabel = node('label', '原因（选填）');
        const reason = node('input', '', 'form-input');
        reason.maxLength = 50;
        reason.placeholder = '出去玩 / 生病等';
        reasonLabel.append(reason);
        function applyVaccine() {
            if (vaccine) {
                start.value = addDays(dateStr, -3);
                end.value = addDays(dateStr, 3);
                start.disabled = end.disabled = true;
                if (!reason.value) reason.value = '疫苗日';
            } else {
                start.value = end.value = dateStr;
                start.disabled = end.disabled = false;
                if (reason.value === '疫苗日') reason.value = '';
            }
        }
        body.append(toggle, startLabel, endLabel, reasonLabel);
        body.append(node('p', '暂停期间不安排新食物排敏，排期自动绕开。', 'planning-hint'));
        const actions = node('div', '', 'planning-actions');
        actions.append(button('取消', closeDialog));
        actions.append(button('保存暂停段', async () => {
            try {
                const result = await api('pauses', 'POST', {
                    start_date: start.value, end_date: end.value, reason: reason.value
                });
                applySchedule(result);
                closeDialog();
                toast('已添加暂停段，之后的排期自动延后');
            } catch (error) {
                message(`保存失败：${error.message}`, true);
            }
        }, 'planning-btn primary'));
        body.append(actions);
        openDialog('划暂停段', body);
    }

    function editPauseDialog(pause) {
        const body = node('div', '', 'planning-dialog-body');
        const vacLabel = node('label', '💉 疫苗接种日（自动前后3天）');
        const vac = node('input', '', 'form-input');
        vac.type = 'date';
        const spanDays = Math.round((new Date(pause.end_date) - new Date(pause.start_date)) / 86400000);
        if (spanDays === 6) vac.value = addDays(pause.start_date, 3);
        vac.addEventListener('change', () => {
            if (!vac.value) return;
            start.value = addDays(vac.value, -3);
            end.value = addDays(vac.value, 3);
            if (!reason.value || reason.value === '疫苗日') reason.value = '疫苗日';
        });
        vacLabel.append(vac);
        const startLabel = node('label', '开始日期');
        const start = node('input', '', 'form-input');
        start.type = 'date';
        start.value = pause.start_date;
        startLabel.append(start);
        const endLabel = node('label', '结束日期');
        const end = node('input', '', 'form-input');
        end.type = 'date';
        end.value = pause.end_date;
        endLabel.append(end);
        const reasonLabel = node('label', '原因（选填）');
        const reason = node('input', '', 'form-input');
        reason.maxLength = 50;
        reason.value = pause.reason || '';
        reasonLabel.append(reason);
        body.append(vacLabel, startLabel, endLabel, reasonLabel);
        body.append(node('p', '改疫苗日直接选上面日期即可；也可手动调整起止。与新时间段冲突的排期会自动顺延；腾出的空档可保留或让后续排敏前移补上。', 'planning-hint'));
        const actions = node('div', '', 'planning-actions');
        actions.append(button('取消', closeDialog));
        const save = async closeGap => {
            try {
                const result = await api(`pauses/${pause.id}`, 'PUT', {
                    start_date: start.value, end_date: end.value, reason: reason.value, close_gap: closeGap
                });
                applySchedule(result);
                closeDialog();
                toast(closeGap ? '暂停段已修改，后续排敏已前移' : '暂停段已修改');
            } catch (error) {
                message(`保存失败：${error.message}`, true);
            }
        };
        actions.append(button('保留空档保存', () => save(false)));
        actions.append(button('保存并前移排期', () => save(true), 'planning-btn primary'));
        body.append(actions);
        openDialog('修改暂停段', body);
    }

    function pauseDeleteDialog(pause) {
        const range = dateRange(pause.start_date,
            Math.round((new Date(pause.end_date) - new Date(pause.start_date)) / 86400000) + 1);
        const body = node('div', '', 'planning-dialog-body');
        body.append(node('p', `删除 ${range}${pause.reason ? ` · ${pause.reason}` : ''} 的暂停段后，被它顺延的排期怎么处理？`, 'planning-hint'));
        const actions = node('div', '', 'planning-actions');
        actions.append(button('取消', closeDialog));
        actions.append(button('保留空档', async () => {
            if (!await actAndReload(() => api(`pauses/${pause.id}`, 'DELETE'))) return;
            closeDialog();
            toast('已删除暂停段，排期保持原位');
        }));
        actions.append(button('删除并前移排期', async () => {
            if (!await actAndReload(() => api(`pauses/${pause.id}?close_gap=1`, 'DELETE'))) return;
            closeDialog();
            toast('已删除暂停段，后续排期已前移');
        }, 'planning-btn primary'));
        body.append(actions);
        openDialog('删除暂停段', body);
    }

    function blockDeleteDialog(block) {
        const range = dateRange(block.start_date, block.days);
        const body = node('div', '', 'planning-dialog-body');
        body.append(node('p', `删除 ${range} ${foodName(block.food_id)} 的排敏计划？食物会回到排敏队列末尾。删除后空出的时段怎么处理？`, 'planning-hint'));
        const actions = node('div', '', 'planning-actions');
        actions.append(button('取消', closeDialog));
        actions.append(button('保留空档', async () => {
            if (!await actAndReload(() => api(`blocks/${block.id}`, 'DELETE'))) return;
            closeDialog();
            toast('已删除排敏计划，后续排期保持原位');
        }));
        actions.append(button('删除并前移排期', async () => {
            if (!await actAndReload(() => api(`blocks/${block.id}?close_gap=1`, 'DELETE'))) return;
            closeDialog();
            toast('已删除排敏计划，后续排期已前移');
        }, 'planning-btn primary'));
        body.append(actions);
        openDialog('删除排敏计划', body);
    }

    // 临时餐次调整已并入 FoodMenu 动作面板（food-menu-actions.js），这里不再单独弹窗

    function normalDialog(dateStr) {
        const body = node('div', '', 'planning-dialog-body');
        if (!schedule.normal_foods.length) {
            body.append(node('p', '还没有已正常的食物。先完成排敏后才能加入常规计划。', 'planning-hint'));
            const actions = node('div', '', 'planning-actions');
            actions.append(button('关闭', closeDialog));
            body.append(actions);
            openDialog('常规计划', body);
            return;
        }
        const group = node('div', '', 'planning-chip-group');
        const chosen = new Set();
        schedule.normal_foods.forEach(food => {
            const chip = button(food.name, () => {
                if (chosen.has(food.id)) {
                    chosen.delete(food.id);
                    chip.classList.remove('active');
                } else {
                    chosen.add(food.id);
                    chip.classList.add('active');
                }
            }, 'planning-chip');
            group.append(chip);
        });
        body.append(node('p', '可一次点选多种「正常」食物，未排敏食物请加入排敏队列。', 'planning-hint'));
        body.append(group);
        const daysLabel = node('label', '连续天数（1–14 天）');
        const chosenDays = { days: 1 };
        daysLabel.append(daysStepper(chosenDays, 1, 14, days => `连续${days}天`));
        body.append(daysLabel);
        const portionsWrap = node('div', '', 'planning-chip-group');
        const portionsState = { value: 1 };
        const buildPortionsChips = () => {
            portionsWrap.replaceChildren();
            [['', '不指定'], ...[0.5, 1, 1.5, 2, 2.5, 3].map(value => [value, `${value}份`]),
             ...[4, 5, 6, 8, 10, 15, 20].map(value => [value, `${value}g`])].forEach(([value, label]) => {
                const chip = button(label, () => {
                    portionsState.value = value === '' ? null : Number(value);
                    buildPortionsChips();
                }, 'planning-chip' + ((portionsState.value ?? '') === value ? ' active' : ''));
                portionsWrap.append(chip);
            });
        };
        buildPortionsChips();
        const portionsLabel = node('label', '每餐份数/克数（谷薯类选克；记录时预填）');
        portionsLabel.append(portionsWrap);
        body.append(portionsLabel);
        const mealLabel = node('label', '餐次（可多选）');
        const mealGroup = node('div', '', 'planning-chip-group');
        const mealChoices = window.MealConfig?.keys || ['breakfast', 'lunch', 'snack', 'dinner'];
        const chosenMeals = new Set(mealChoices.includes('lunch') && mealChoices.includes('dinner')
            ? ['lunch', 'dinner'] : mealChoices.slice(0, 2));
        mealChoices.forEach((value) => {
            const label = window.MealConfig?.labels?.[value] || value;
            const chip = button(label, () => {
                if (chosenMeals.has(value)) {
                    chosenMeals.delete(value);
                    chip.classList.remove('active');
                } else {
                    chosenMeals.add(value);
                    chip.classList.add('active');
                }
            }, 'planning-chip' + (chosenMeals.has(value) ? ' active' : ''));
            mealGroup.append(chip);
        });
        mealLabel.append(mealGroup);
        body.append(mealLabel);
        const actions = node('div', '', 'planning-actions');
        actions.append(button('取消', closeDialog));
        actions.append(button('保存常规计划', async () => {
            if (!chosen.size) {
                message('请至少选择一种食物', true);
                return;
            }
            if (!chosenMeals.size) {
                message('请至少选择一个餐次', true);
                return;
            }
            try {
                const result = await api('normals', 'POST', {
                    food_ids: [...chosen], start_date: dateStr, days: chosenDays.days,
                    meal: [...chosenMeals], portions: portionsState.value
                });
                applySchedule(result);
                closeDialog();
                toast(chosen.size > 1 ? `已为 ${chosen.size} 种食物添加常规计划` : '已添加常规计划');
            } catch (error) {
                message(`保存失败：${error.message}`, true);
            }
        }, 'planning-btn primary'));
        body.append(actions);
        openDialog(`常规计划 · ${dateStr}`, body);
    }

    // ---------- 通用 ----------

    // 首次排期还没加载完就被点到：没有数据可操作。提示并拦住，而不是抛错（空弹窗、点了没反应）
    function scheduleReady() {
        if (scheduleLoaded) return true;
        message(scheduleLoadError ? '排期加载失败，请刷新页面重试' : '排期还在加载，稍等一下再点', scheduleLoadError);
        return false;
    }

    function applySchedule(result) {
        schedule = { ...schedule, ...result };
        paletteMap = buildColorMap();
        renderQueue();
        renderConflicts();
        renderMovebar();
        renderCalendar();
        renderDayDetail();
        renderAgenda();
    }

    async function run(text, action) {
        if (!window.confirm(text)) return;
        try {
            const result = await action();
            if (result && result.blocks) applySchedule(result);
            else await reload();
            toast('操作成功');
        } catch (error) {
            message(`操作失败：${error.message}`, true);
        }
    }

    async function reload() {
        message('正在加载排期…');
        scheduleLoadError = false;
        try {
            const result = await api('schedule');
            const board = await api('board');
            result.board_foods = board.foods;
            schedule = result;
            scheduleLoaded = true;
            paletteMap = buildColorMap();
            // 首次进入默认选中今天：当天安排与常规计划入口直达，无需先手动点日期
            if (!selectedDay) selectedDay = schedule.today;
            message();
            renderQueue();
            renderConflicts();
            renderMovebar();
            renderCalendar();
            renderDayDetail();
            renderAgenda();
        } catch (error) {
            scheduleLoadError = true;
            message(`加载失败：${error.message}`, true);
        }
    }

    function openDialog(title, body) {
        element('dialog-title').textContent = title;
        element('dialog-body').replaceChildren(body);
        element('overlay').hidden = false;
        document.body.style.overflow = 'hidden';
    }

    function closeDialog() {
        element('overlay').hidden = true;
        document.body.style.overflow = '';
    }

    element('auto').addEventListener('click', () => run('按队列顺序自动生成排期？将接在现有排期之后，绕开暂停段。', () => api('schedule/auto', 'POST')));
    element('repack').addEventListener('click', async () => {
        if (!scheduleReady()) return;
        if (!window.confirm('把未来的排期恢复为首尾相接？进行中的观察和暂停段不会被移动。')) return;
        const before = schedule.blocks.map(block => `${block.id}:${block.start_date}`).join('|');
        try {
            const result = await api('schedule/repack', 'POST');
            applySchedule(result);
            const after = schedule.blocks.map(block => `${block.id}:${block.start_date}`).join('|');
            toast(after === before ? '排期本来就连着，无需调整' : '已恢复首尾相接');
        } catch (error) {
            message(`操作失败：${error.message}`, true);
        }
    });
    element('queue-add').addEventListener('click', openQueuePicker);
    // 翻月要基于排期里的"今天"，首次排期加载完之前没有基准
    element('prev').addEventListener('click', () => { if (!scheduleReady()) return; monthCursor = shiftMonth(-1); renderCalendar(); renderAgenda(); });
    element('next').addEventListener('click', () => { if (!scheduleReady()) return; monthCursor = shiftMonth(1); renderCalendar(); renderAgenda(); });

    // 排期视图切换：完整辅食（排敏+常规） / 仅排敏；偏好记入本地
    const viewButtons = { full: element('view-full'), screening: element('view-screening') };
    function applyViewMode() {
        // 高亮和偏好先落：首次排期还没加载完时点切换，加载完会按当前 viewMode 渲染，高亮要跟得上
        Object.entries(viewButtons).forEach(([mode, btn]) => btn.classList.toggle('active', mode === viewMode));
        localStorage.setItem('planning-view', viewMode);
        if (!schedule) return;
        renderCalendar();
        renderAgenda();
        renderDayDetail();
    }
    Object.entries(viewButtons).forEach(([mode, btn]) =>
        btn.addEventListener('click', () => { if (viewMode !== mode) { viewMode = mode; applyViewMode(); } }));
    Object.entries(viewButtons).forEach(([mode, btn]) => btn.classList.toggle('active', mode === viewMode));
    // 选段编辑：进入后先点起始日、再点结束日，当天详情切换为整段编辑器
    element('range').addEventListener('click', () => {
        if (movingBlock !== null) return;
        if (rangeSel || rangePicking) {
            exitRangeMode();
            return;
        }
        rangePicking = true;
        rangeAnchor = null;
        element('range').classList.add('active');
        renderMovebar();
    });
    element('overlay').addEventListener('click', event => {
        if (event.target === element('overlay')) closeDialog();
    });
    document.addEventListener('keydown', event => {
        if (event.key !== 'Escape') return;
        if (!element('overlay').hidden) closeDialog();
        else if (rangeSel || rangePicking) exitRangeMode();
    });

    function shiftMonth(count) {
        const [year, month] = monthCursor.split('-').map(Number);
        const date = new Date(year, month - 1 + count, 1);
        return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;
    }

    const elderButton = element('elder');
    function applyElder(on) {
        document.body.classList.toggle('elder', on);
        elderButton.textContent = on ? 'A- 标准' : 'A+ 大字';
    }
    elderButton.addEventListener('click', () => {
        const on = !document.body.classList.contains('elder');
        applyElder(on);
        try { localStorage.setItem('elder-mode', on ? '1' : '0'); } catch (error) {}
    });
    try { applyElder(localStorage.getItem('elder-mode') === '1'); } catch (error) { applyElder(false); }

    reload();
})();
