(() => {
    const element = name => document.getElementById(`food-intake-${name}`);
    const ORDINALS = ['①', '②', '③', '④', '⑤', '⑥', '⑦', '⑧', '⑨', '⑩'];
    const ordinalBadge = index => ORDINALS[index - 1] || `第${index}笔`;
    const slotLabelOf = time => window.MealConfig?.labels?.[window.MealConfig.slotForTime(time)] || '';
    const amounts = ['一勺尖', '一勺', '两勺', '三勺', '半碗', '一碗'];
    // 备餐按份记录的量值（与后端 PORTION_AMOUNTS 对齐）；编辑器里作为额外选项呈现
    const portionAmounts = ['0.5份', '1份', '1.5份', '2份', '2.5份', '3份', '3.5份', '4份'];
    const gramAmount = value => (/^\d{1,2}g$/.test(value) ? value : null);
    const allAmounts = [...amounts, ...portionAmounts];
    const portionOfV = value => (typeof value === 'string' && value.endsWith('份') ? Number(value.slice(0, -1)) : null);
    const gramOfV = value => (typeof value === 'string' && value.endsWith('g') ? Number(value.slice(0, -1)) : null);
    // 备餐批次与克模式（谷薯类）：决定每种食物的计量单位
    let batchByFood = {};
    const isGramFood = food => {
        if (!food || batchByFood[food.id]) return false;
        const category = context.categories.find(item => item.id === food.category_id);
        return category?.name === '谷薯类';
    };
    function unitAwareAmount(food) {
        if (batchByFood[food.id]) return '1份';
        if (isGramFood(food)) return '6g';
        return amounts[Math.min(Math.max(food.position || 1, 1), 4) - 1];
    }
    const ratings = { 喜欢: '😋 喜欢', 一般: '😐 一般', 拒绝: '🥴 拒绝' };
    const statuses = { untouched: '未排敏', screening: '排敏中', normal: '正常', allergic: '过敏' };
    let context = null;
    let blocks = [];
    let selectedDate = '';
    let selectedTime = '';
    let dirty = false;
    let busy = false;
    let pickerIndex = null;
    let pickerOpener = null;
    let opener = null;
    let historyVersion = 0;

    function today() {
        const parts = new Intl.DateTimeFormat('en-CA', {
            timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit'
        }).formatToParts(new Date());
        const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
        return `${values.year}-${values.month}-${values.day}`;
    }

    function nowTime() {
        return new Intl.DateTimeFormat('en-GB', {
            timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
        }).format(new Date());
    }

    async function api(path, data) {
        const response = await fetch(`/api/${path}`, {
            method: data === undefined ? 'GET' : 'POST',
            cache: 'no-store',
            headers: data === undefined ? {} : { 'Content-Type': 'application/json' },
            body: data === undefined ? undefined : JSON.stringify(data)
        });
        const result = await response.json();
        if (!response.ok) throw new Error(result.error || '操作失败，请稍后重试');
        return result;
    }

    function node(tag, text, className = '') {
        const result = document.createElement(tag);
        if (text) result.textContent = text;
        if (className) result.className = className;
        return result;
    }

    function button(text, handler, className = '') {
        const result = node('button', text, className);
        result.type = 'button';
        result.addEventListener('click', handler);
        return result;
    }

    function message(text = '', error = false) {
        element('message').textContent = text;
        element('message').hidden = !text;
        element('message').dataset.error = String(error);
        if (error) element('message').scrollIntoView({ block: 'nearest' });
    }

    function setBusy(value) {
        busy = value;
        element('fields').disabled = value;
        element('close').disabled = value;
        element('modal').setAttribute('aria-busy', String(value));
    }

    function discard() {
        return !dirty || window.confirm('有尚未保存的辅食记录，确定放弃这些修改吗？');
    }

    function close() {
        if (busy || !discard()) return false;
        closePicker(false);
        element('modal').classList.remove('active');
        document.body.style.overflow = '';
        dirty = false;
        opener?.focus();
        return true;
    }

    function foodFor(block) {
        return context.foods.find(food => food.id === block.food_id);
    }

    function isExisting(block) {
        return block.id != null && block.original_food_id === block.food_id;
    }

    // 同科已有通过排敏的食物（后端 family_passed）：不用单独排敏、可与其他新食物同期；记的时候照常进入观察
    const familyPassed = food => food?.status === 'untouched' && !!food.family_passed;

    function defaultMode(food) {
        return food.status === 'untouched' ? 'start' : food.status === 'allergic' ? 'only' : 'keep';
    }

    function suggestedAmount(food) {
        return unitAwareAmount(food);
    }

    // 第一次吃（开始排敏）时的搭配把关；首页记录面板、首页选食物弹窗也经 window.confirmScreeningStart 用它。
    // 同一天第一次吃的新食物最多两种，其中纯新最多一种（观察期里也不能有别的纯新）——出了反应才分得清是谁。
    // 只提醒不阻断：宝宝已经吃了的得能记下来，家长确认后照记。
    // starters：[{ id, name, strict }]，strict=按纯新算（重新尝试的过敏食物）；dateValue：这笔的日期（补记看当天）。
    // 同科已通过但家长在排敏规划里选了「严苛排敏」的，也按纯新算（看板 food.strict_screening）。
    async function confirmScreeningStart(starters, dateValue = today()) {
        if (!starters.length) return true;
        const board = await api('screening/board');
        const half = id => board.foods.some(food => food.id === id && food.family_passed && !food.strict_screening);
        const ids = starters.map(item => item.id);
        const newPure = starters.filter(item => item.strict || !half(item.id));
        const newHalf = starters.filter(item => !item.strict && half(item.id));
        const names = items => items.map(item => item.name);
        // 按纯新对待的：同科没通过的，或者同科已通过但选了严苛排敏的
        const strictFood = food => !food.family_passed || !!food.strict_screening;
        // 当天别的第一次吃 = 进行中的观察从当天开始
        const firstEaten = board.foods.filter(food => food.status === 'screening'
            && food.start_date === dateValue && !ids.includes(food.id));
        const otherPure = firstEaten.filter(strictFood).map(food => food.name);
        const otherHalf = firstEaten.filter(food => !strictFood(food)).map(food => food.name);
        const dayLabel = dateValue === today() ? '今天'
            : `${Number(dateValue.slice(5, 7))}月${Number(dateValue.slice(8))}日`;
        if (newPure.length >= 2) {
            return window.confirm(`这笔里「${names(newPure).join('、')}」都是第一次吃。纯新食材要一种一种引入，同时吃出了反应难以归因。确定仍要记录吗？`);
        }
        if (newPure.length) {
            const other = board.foods.find(food => food.status === 'screening'
                && strictFood(food) && !ids.includes(food.id));
            if (other) {
                return window.confirm(
                    `「${other.name}」正在排敏观察中。同时引入「${names(newPure).join('、')}」会让过敏反应难以归因，建议等观察期结束。确定仍要记录吗？`);
            }
        }
        const all = [...names(newPure), ...names(newHalf), ...otherPure, ...otherHalf];
        if (all.length >= 3) {
            return window.confirm(`「${all.join('、')}」都是${dayLabel}第一次吃。同一天最多两种新食材第一次吃，多了出了反应难判断。确定仍要记录吗？`);
        }
        return true;
    }

    function selectOccasion() {
        const occasion = (context.occasions || []).find(item => item.time === selectedTime);
        blocks = (occasion ? occasion.entries : []).map(entry => ({
            ...entry, original_food_id: entry.food_id, mode: 'keep'
        }));
        dirty = false;
        closePicker(false);
        element('title').textContent = blocks.length
            ? `编辑 ${selectedTime} 这笔${slotLabelOf(selectedTime) ? `（${slotLabelOf(selectedTime)}）` : ''}`
            : '添加辅食记录';
        renderBlocks();
    }

    async function loadEditor(dateValue, timeValue) {
        setBusy(true);
        message('正在加载食物和这笔记录…');
        try {
            const [result, prepData] = await Promise.all([
                api(`entries?date=${encodeURIComponent(dateValue)}`),
                fetch('/api/prep/overview', { cache: 'no-store' })
                    .then(response => response.ok ? response.json() : null).catch(() => null)
            ]);
            context = result;
            batchByFood = {};
            (prepData?.batches || []).forEach(batch => { batchByFood[batch.food_id] = batch; });
            selectedDate = dateValue;
            selectedTime = timeValue || '';
            element('date').value = selectedDate;
            element('time').value = selectedTime;
            selectOccasion();
            message();
        } catch (error) {
            element('date').value = selectedDate || dateValue;
            message(`加载失败：${error.message}。可点击“重新载入这笔”重试。`, true);
        } finally {
            setBusy(false);
        }
    }

    async function open(dateValue = today(), timeValue = null) {
        if (busy || (element('modal').classList.contains('active') && !discard())) return;
        opener = document.activeElement;
        context = null;
        blocks = [];
        dirty = false;
        selectedDate = dateValue;
        selectedTime = timeValue || (dateValue === today() ? nowTime() : '');
        element('date').max = today();
        element('date').value = selectedDate;
        element('time').value = selectedTime;
        closePicker(false);
        element('blocks').replaceChildren();
        element('add').disabled = true;
        element('save').disabled = true;
        element('empty').textContent = '';
        element('date').closest('label').hidden = false;
        element('modal').classList.add('active');
        document.body.style.overflow = 'hidden';
        await loadEditor(selectedDate, selectedTime);
        element(timeValue ? 'time' : 'date').focus();
    }

    function stepperControl(get, set, min, max, step, format) {
        const row = node('div', '', 'food-intake-stepper');
        const refresh = () => { value.textContent = format(get()); };
        const minus = button('−', () => { if (get() - step >= min) { set(Math.round((get() - step) * 10) / 10); refresh(); } });
        const value = node('span', format(get()), 'food-intake-stepper-value');
        const plus = button('＋', () => { if (get() + step <= max) { set(Math.round((get() + step) * 10) / 10); refresh(); } });
        row.append(minus, value, plus);
        return row;
    }

    function choices(label, options, selected, onChange) {
        const group = node('div', '', 'food-intake-options');
        group.setAttribute('role', 'group');
        group.setAttribute('aria-label', label);
        options.forEach(([value, text]) => {
            const choice = button(text, () => onChange(value));
            choice.setAttribute('aria-pressed', String(selected === value));
            choice.dataset.choice = `${label}:${value}`;
            group.append(choice);
        });
        return group;
    }

    function renderBlocks() {
        const container = element('blocks');
        const focusedBlock = document.activeElement.closest('.food-intake-block');
        const focusedIndex = focusedBlock ? [...container.children].indexOf(focusedBlock) : -1;
        const focusedChoice = document.activeElement.dataset.choice;
        container.replaceChildren();
        element('empty').textContent = blocks.length ? '' : '这笔还没有食物，点击“＋ 新增食物”从辅食库选择。';
        element('add').disabled = !context;
        element('save').disabled = !context;
        blocks.forEach((block, index) => {
            const food = foodFor(block);
            const card = node('section', '', 'food-intake-block');
            const header = node('div', '', 'food-intake-block-header');
            header.append(button(`${block.food_name} · 更换`, () => showPicker(index)));
            const remove = button('×', () => {
                blocks.splice(index, 1);
                dirty = true;
                closePicker(false);
                renderBlocks();
            });
            remove.setAttribute('aria-label', `移除${block.food_name}`);
            header.append(remove);
            card.append(header);
            // 同科已通过的：家长在排敏规划里选了严苛排敏的按纯新对待，其余不用单独排敏
            const passedNote = food?.strict_screening
                ? `（${food.family || '同科'}已有通过排敏的食物，已选严苛排敏，按纯新对待）`
                : `（${food.family || '同科'}已有通过排敏的食物，不用单独排敏，可与其他新食物一起吃）`;
            const currentStatus = !food ? '食物已从辅食库删除，保留历史名称'
                : `当前状态：${statuses[food.status]}${familyPassed(food) ? passedNote : ''}`;
            card.append(node('p', currentStatus, 'food-intake-hint'));
            if (food?.status === 'screening') {
                const historical = selectedDate < food.start_date;
                card.append(node('p', historical ? '此日期早于当前排敏轮次，仅补记摄入，不计入本轮进度。' :
                    `已记录 ${food.eaten_days}/${food.observe_days} 个进食日；本次为第 ${food.position} 个进食日，建议量：${suggestedAmount(food)}。不会自动判定耐受。`, 'food-intake-hint'));
            }
            if (!isExisting(block) && food && ['untouched', 'allergic'].includes(food.status)) {
                const options = food.status === 'untouched' ?
                    // 未排敏的（含同科已通过的）都按开始排敏记；观察天数取后端给的「开始排敏会用到的天数」
                    [['start', `开始排敏（默认观察${food.observe_days}天）`], ['normal', '已耐受，直接记正常']] :
                    [['retry', '按新一轮排敏记录'], ['only', '仅记录（误食等）']];
                if (food.status === 'allergic') card.append(node('p', '⚠️ 此食物已标记过敏，请确认记录方式。', 'food-intake-hint'));
                card.append(choices('排敏记录方式', options, block.mode, value => {
                    block.mode = value;
                    if (value === 'normal' && block.auto_amount) block.amount = '';
                    if (!block.amount && ['start', 'retry'].includes(value)) {
                        block.amount = amounts[0];
                        block.auto_amount = true;
                    }
                    dirty = true;
                    renderBlocks();
                }));
            }
            card.append(node('h3', '进食量（必选）'));
            const foodInfo = context.foods.find(item => item.id === block.food_id);
            const batch = batchByFood[block.food_id];
            if (batch) {
                // 备餐食物按份：步进器 + 余量提示
                if (portionOfV(block.amount) == null && block.amount !== '0份') block.amount = '1份';
                card.append(stepperControl(
                    () => portionOfV(block.amount) ?? 1,
                    value => { block.amount = `${value}份`; block.auto_amount = false; dirty = true; },
                    0, 4, 0.5, value => (value ? `${value}份` : '不吃')
                ));
                card.append(node('p',
                    batch.exhausted ? '此批次已用完，仍按份记录（不扣库存）。'
                        : `剩${batch.portions_left}份${batch.grams_per_portion ? ` · 每份约${batch.grams_per_portion}g` : ''}`,
                    'food-intake-hint'));
            } else if (isGramFood(foodInfo)) {
                // 干粉主食按克
                if (gramOfV(block.amount) == null) block.amount = '6g';
                card.append(stepperControl(
                    () => gramOfV(block.amount) ?? 6,
                    value => { block.amount = `${value}g`; block.auto_amount = false; dirty = true; },
                    2, 30, 1, value => `${value}g`
                ));
            } else {
                const options = [...amounts,
                    ...portionAmounts.filter(value => value === block.amount),
                    ...(gramAmount(block.amount) ? [block.amount] : [])];
                card.append(choices('进食量', options.map(value => [value, value]), block.amount, value => {
                    block.amount = value;
                    block.auto_amount = false;
                    dirty = true;
                    renderBlocks();
                }));
            }
            card.append(node('h3', '接受度（选填，再点可取消）'));
            card.append(choices('接受度', Object.entries(ratings), block.rating, value => {
                block.rating = block.rating === value ? null : value;
                dirty = true;
                renderBlocks();
            }));
            const label = node('label', '备注（选填）');
            const input = node('input', '', 'form-input');
            input.type = 'text';
            input.maxLength = 500;
            input.value = block.note || '';
            input.placeholder = '例如：蒸熟压泥';
            input.addEventListener('input', () => {
                block.note = input.value;
                dirty = true;
            });
            label.append(input);
            card.append(label);
            container.append(card);
        });
        if (focusedIndex >= 0 && focusedChoice) {
            const replacement = [...(container.children[focusedIndex]?.querySelectorAll('[data-choice]') || [])]
                .find(control => control.dataset.choice === focusedChoice);
            replacement?.focus({ preventScroll: true });
        }
    }

    function showPicker(index = null) {
        pickerIndex = index;
        pickerOpener = document.activeElement;
        element('search').value = '';
        element('category').replaceChildren(new Option('全部品类', ''));
        context.categories.forEach(category => {
            element('category').add(new Option(`${category.emoji} ${category.name}`, String(category.id)));
        });
        element('picker-title').textContent = index === null ? '选择食物' : '更换食物';
        element('picker').classList.add('active');
        renderPicker();
        element('search').focus();
    }

    function closePicker(restoreFocus = true) {
        const wasOpen = element('picker').classList.contains('active');
        element('picker').classList.remove('active');
        pickerIndex = null;
        if (wasOpen && restoreFocus) {
            (pickerOpener?.isConnected ? pickerOpener : element('add')).focus();
        }
    }

    function renderPicker() {
        const query = element('search').value.trim().toLocaleLowerCase();
        const categoryFilter = element('category').value;
        const container = element('picker-list');
        container.replaceChildren();
        context.categories.forEach(category => {
            if (categoryFilter && String(category.id) !== categoryFilter) return;
            const foods = context.foods.filter(food => food.category_id === category.id &&
                `${food.name} ${category.name}`.toLocaleLowerCase().includes(query));
            if (!foods.length) return;
            container.append(node('h3', `${category.emoji} ${category.name}${category.is_high_allergen ? ' ⚠️ 高致敏品类' : ''}`));
            const group = node('div', '', 'food-intake-options');
            foods.forEach(food => {
                const duplicate = blocks.some((block, index) => index !== pickerIndex && block.food_id === food.id);
                const select = button('', () => {
                    const index = pickerIndex;
                    const previous = index === null ? null : blocks[index];
                    const block = {
                        id: previous?.id ?? null,
                        original_food_id: previous?.original_food_id ?? null,
                        food_id: food.id, food_name: food.name,
                        amount: previous ? previous.amount :
                            food.status === 'screening' && selectedDate >= food.start_date ? suggestedAmount(food) :
                                food.status === 'untouched' ? amounts[0] : '',
                        rating: previous?.rating ?? null, note: previous?.note ?? '', mode: defaultMode(food)
                    };
                    block.auto_amount = !previous && ['untouched', 'screening'].includes(food.status);
                    if (index === null) blocks.push(block);
                    else blocks[index] = block;
                    dirty = true;
                    closePicker(false);
                    renderBlocks();
                    // 焦点落回新增/更换后的食物块，键盘流不被弹窗打断
                    const target = element('blocks').children[index ?? blocks.length - 1];
                    target?.scrollIntoView({ block: 'nearest' });
                    target?.querySelector('button')?.focus({ preventScroll: true });
                });
                select.classList.add('food-intake-picker-food');
                // 💩 跟在食物名后面（不是整行末尾）：行右侧是状态文字
                const name = node('span', food.name, 'food-intake-picker-food-name');
                select.append(
                    window.FoodBadge?.attach(name, food) || name,
                    // 同科已通过的未排敏食物：状态列写「同科已通过」（不用单独排敏，记完照常进入观察）；选了严苛的注明
                    node('span', duplicate ? '已添加' : familyPassed(food)
                        ? (food.strict_screening ? '同科已通过 · 严苛' : '同科已通过') : statuses[food.status],
                        'food-intake-picker-food-status')
                );
                select.disabled = duplicate;
                group.append(select);
            });
            container.append(group);
        });
        if (!container.children.length) container.append(node('p', '没有匹配的食物，可调整搜索或前往辅食库添加。', 'food-intake-hint'));
    }

    async function save(event) {
        event.preventDefault();
        if (busy || !context) return;
        if (blocks.some(block => !allAmounts.includes(block.amount) && !gramAmount(block.amount))) {
            message('请为每种食物选择进食量。', true);
            return;
        }
        const oldEntries = (context.occasions || []).find(item => item.time === selectedTime)?.entries || [];
        if (!blocks.length && !oldEntries.length) {
            message('请先添加至少一种食物。', true);
            return;
        }
        const removed = oldEntries.some(entry => !blocks.some(block => block.id === entry.id));
        if (removed && !window.confirm('保存后会删除从这笔移除的记录，确定保存吗？')) return;
        const targetDate = element('date').value;
        const targetTime = element('time').value;
        if (!targetDate || targetDate > today()) {
            message('请选择有效日期（不能晚于今天）。', true);
            return;
        }
        if (!targetTime) {
            message('请填写这笔的进食时间。', true);
            return;
        }
        // 改日期/时间 = 挪这笔：目标位置已有别的笔记时先提示，避免静默合并
        const moving = targetDate !== selectedDate || targetTime !== selectedTime;
        // 这笔里第一次吃的（开始排敏 / 重新尝试）先过一遍搭配把关；家长取消就不保存，输入留着
        const starters = blocks.filter(block => !isExisting(block) && ['start', 'retry'].includes(block.mode))
            .map(block => ({ id: block.food_id, name: block.food_name, strict: block.mode === 'retry' }));
        try {
            if (!(await confirmScreeningStart(starters, targetDate))) return;
        } catch (error) {
            message(`保存失败：${error.message}。输入已保留。`, true);
            return;
        }
        setBusy(true);
        message('正在保存这笔…');
        try {
            if (moving && targetDate !== selectedDate) {
                const targetContext = await api(`entries?date=${encodeURIComponent(targetDate)}`);
                const clash = (targetContext.occasions || [])
                    .find(item => item.time === targetTime
                        && item.entries.some(entry => !blocks.some(block => block.id === entry.id)));
                if (clash) {
                    message(`目标日期 ${targetTime} 已有另一笔（${clash.entries.map(row => row.food_name).join('、')}），请先到那边编辑合并。`, true);
                    setBusy(false);
                    return;
                }
            }
            const payload = {
                date: targetDate, time: targetTime,
                revision: context.day_revision,
                ids: oldEntries.map(entry => entry.id),
                entries: blocks.map(block => ({
                    id: block.id, food_id: block.food_id, amount: block.amount,
                    rating: block.rating, note: block.note, mode: block.mode
                }))
            };
            context = await api('meals', payload);
            selectedDate = targetDate;
            selectedTime = targetTime;
            dirty = false;
            if (element('history-date')) {
                element('history-date').value = selectedDate;
                await loadHistory();
            }
            setBusy(false);
            close();
            showToast(`已保存 ${targetTime} 这笔辅食记录`);
            // 通知宿主页面这笔有变动：全部记录页据此重取辅食行（首页靠轮询刷新，不监听）
            window.dispatchEvent(new CustomEvent('food-intake:saved', { detail: { date: targetDate, time: targetTime } }));
        } catch (error) {
            message(`保存失败：${error.message}。输入已保留。`, true);
        } finally {
            setBusy(false);
        }
    }

    async function loadHistory() {
        if (!element('history-date') || !element('history-list')) return;
        const version = ++historyVersion;
        const dateValue = element('history-date').value;
        element('history-message').textContent = '正在加载辅食记录…';
        element('history-list').replaceChildren();
        try {
            const result = await api(`entries?date=${encodeURIComponent(dateValue)}`);
            if (version !== historyVersion) return;
            const occasions = result.occasions || [];
            element('history-message').textContent = occasions.length ? '' : '这一天还没有辅食记录。';
            occasions.forEach((occasion, index) => {
                const card = node('article', '', 'food-intake-meal-card');
                // 标题不带餐次名：时间已在标题里，餐次是读取时按当前餐次配置从时间推导的（编辑器标题仍保留）
                card.append(node('h3', `${ordinalBadge(index + 1)} ${occasion.time}`));
                occasion.entries.forEach(entry => {
                    card.append(node('p', `${entry.food_name} · ${entry.amount}${entry.rating ? ` · ${ratings[entry.rating]}` : ''}${entry.note ? ` · ${entry.note}` : ''}`));
                });
                card.append(button('编辑这笔', () => open(dateValue, occasion.time)));
                element('history-list').append(card);
            });
            const addCard = node('article', '', 'food-intake-meal-card');
            addCard.append(button('＋ 记一笔', () => open(dateValue, null)));
            element('history-list').append(addCard);
        } catch (error) {
            if (version !== historyVersion) return;
            element('history-message').textContent = `辅食记录加载失败：${error.message}`;
            element('history-list').append(button('重试加载辅食记录', loadHistory));
        }
    }

    element('date').addEventListener('change', () => {
        const dateValue = element('date').value;
        if (!dateValue || dateValue > today() || !discard()) {
            element('date').value = selectedDate;
            return;
        }
        // 改日期 = 保存时把这笔挪过去；这里只校验，不重载
        dirty = true;
    });
    element('reload').addEventListener('click', () => {
        if (discard()) loadEditor(selectedDate, selectedTime);
    });
    element('add').addEventListener('click', () => showPicker());
    element('close').addEventListener('click', close);
    element('cancel').addEventListener('click', close);
    element('form').addEventListener('submit', save);
    element('search').addEventListener('input', renderPicker);
    element('search').addEventListener('keydown', event => {
        if (event.key === 'Enter') event.preventDefault();
    });
    element('category').addEventListener('change', renderPicker);
    element('picker-cancel').addEventListener('click', () => closePicker());
    element('picker-close').addEventListener('click', () => closePicker());
    element('picker').addEventListener('click', event => {
        if (event.target === element('picker')) closePicker();
    });
    element('picker').addEventListener('keydown', event => {
        if (event.key === 'Escape') {
            event.preventDefault();
            closePicker();
        }
        if (event.key === 'Tab') {
            const controls = [...element('picker').querySelectorAll('button, input, select')]
                .filter(control => !control.matches(':disabled') && control.getClientRects().length);
            const first = controls[0];
            const last = controls[controls.length - 1];
            if (event.shiftKey && document.activeElement === first) {
                event.preventDefault();
                last?.focus();
            } else if (!event.shiftKey && document.activeElement === last) {
                event.preventDefault();
                first?.focus();
            }
        }
    });
    element('library').addEventListener('click', event => {
        if (busy || !discard()) event.preventDefault();
        else dirty = false;
    });
    element('modal').addEventListener('keydown', event => {
        if (event.key === 'Escape') {
            event.preventDefault();
            close();
        }
        if (event.key === 'Tab') {
            const controls = [...element('modal').querySelectorAll('button, input, select, a[href]')]
                .filter(control => !control.matches(':disabled') && control.getClientRects().length);
            const first = controls[0];
            const last = controls[controls.length - 1];
            if (event.shiftKey && document.activeElement === first) {
                event.preventDefault();
                last?.focus();
            } else if (!event.shiftKey && document.activeElement === last) {
                event.preventDefault();
                first?.focus();
            }
        }
    });
    window.addEventListener('beforeunload', event => {
        if (!dirty) return;
        event.preventDefault();
        event.returnValue = '';
    });
    window.addEventListener('pageshow', event => { if (event.persisted) loadHistory(); });
    if (element('history-date')) {
        element('history-date').value = today();
        element('history-date').max = today();
        element('history-date').addEventListener('change', loadHistory);
        loadHistory();
    }
    window.foodIntake = { open, close };
    window.confirmScreeningStart = confirmScreeningStart;
})();
