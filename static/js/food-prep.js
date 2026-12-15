/* 备餐批次 + 记录面板（按笔）：首页专用。
   弹层复用 food-menu-actions.css 的 .fma-* 样式，步进器复用 index.css 的 .amount-control。
   一笔 = 同日同进食时间的一组条目：时间为主输入，餐次标签由时间落槽推导（MealConfig.slotForTime）；
   计划菜经「带入」托盘进列表，不自动带量，避免提前记水果时被计划污染。
   数据流：/api/prep/overview（横幅+面板共用）、/api/meals（按笔替换）、/api/prep/batches。 */
(() => {
    'use strict';

    const PRESETS = ['一勺尖', '一勺', '两勺', '三勺', '半碗', '一碗'];
    const PORTIONS = [0.5, 1, 1.5, 2, 2.5, 3, 3.5, 4];
    const ORDINALS = ['①', '②', '③', '④', '⑤', '⑥', '⑦', '⑧', '⑨', '⑩'];
    const ordinalBadge = index => ORDINALS[index - 1] || `第${index}笔`;

    function node(tag, text, className = '') {
        const result = document.createElement(tag);
        if (text) result.textContent = text;
        if (className) result.className = className;
        return result;
    }

    function toast(text) {
        window.showToast?.(text);
    }

    async function api(path, method = 'GET', data) {
        const response = await fetch(`/api/${path}`, {
            method, cache: 'no-store',
            headers: data === undefined ? {} : { 'Content-Type': 'application/json' },
            body: data === undefined ? undefined : JSON.stringify(data)
        });
        const result = await response.json();
        if (!response.ok) throw new Error(result.error || '操作失败，请稍后重试');
        return result;
    }

    function today() {
        return new Intl.DateTimeFormat('en-CA', {
            timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit'
        }).format(new Date());
    }

    function nowTime() {
        return new Intl.DateTimeFormat('en-GB', {
            timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
        }).format(new Date());
    }

    function portionOf(amount) {
        return typeof amount === 'string' && amount.endsWith('份') ? Number(amount.slice(0, -1)) : null;
    }

    function gramOf(amount) {
        return typeof amount === 'string' && amount.endsWith('g') ? Number(amount.slice(0, -1)) : null;
    }

    // ---------- 弹层骨架（复用 .fma-* 样式） ----------

    let overlay = null;
    let overlayOnClose = null;

    function closePanel() {
        const onClose = overlayOnClose;
        overlay?.remove();
        overlay = null;
        overlayOnClose = null;
        document.body.style.overflow = '';
        onClose?.();
    }

    function openOverlay(title, onClose = null) {
        closePanel();
        overlayOnClose = onClose;
        overlay = node('div', '', 'fma-overlay');
        overlay.addEventListener('click', event => {
            if (event.target === overlay) closePanel();
        });
        const dialog = node('div', '', 'fma-dialog');
        dialog.setAttribute('role', 'dialog');
        dialog.setAttribute('aria-modal', 'true');
        const head = node('div', '', 'fma-head');
        head.append(node('h2', title, 'fma-title'));
        const close = node('button', '✕', 'fma-close');
        close.type = 'button';
        close.setAttribute('aria-label', '关闭');
        close.addEventListener('click', closePanel);
        head.append(close);
        dialog.append(head);
        overlay.append(dialog);
        document.body.append(overlay);
        document.body.style.overflow = 'hidden';
        return dialog;
    }

    // ＋加一个二层抽屉：叠在记录弹窗上（独立 overlay，关掉只回记录弹窗）。
    // 固定高度骨架：标题/搜索固定、列表内部滚动、「选完了」固定在底；默认只列"最近吃过"，输入即联想（平铺）。
    // 多选：点 chip 只翻转选中、抽屉不关，点「选完了」一次性带回；✕/点遮罩/Esc = 放弃本次选择。
    // 打开时不聚焦搜索框（多半直接挑最近吃过的，别唤键盘），焦点落在抽屉本身
    // options：title 换标题；groups 给了且解析得出食物时，空搜索按树形分组显示（组标题可折叠），否则照旧「最近吃过」；
    // onManage 给了时标题栏多一个「管理」按钮；onClose 在抽屉关掉时回调（管理弹窗靠它知道自己头顶的抽屉关了）
    function openFoodPicker(candidates, categories, onPick, options = {}) {
        const pickerOverlay = node('div', '', 'fma-overlay fp-picker-overlay');
        pickerOverlay.addEventListener('click', event => {
            if (event.target === pickerOverlay) dismiss();
        });
        const sheet = node('div', '', 'fma-dialog fp-picker-sheet');
        sheet.setAttribute('role', 'dialog');
        sheet.setAttribute('aria-modal', 'true');
        sheet.tabIndex = -1;
        const head = node('div', '', 'fma-head');
        head.append(node('h2', options.title || '加一个食物', 'fma-title'));
        const tools = node('div', '', 'fp-picker-tools');
        if (options.onManage) {
            const manage = node('button', '管理', 'fp-picker-manage');
            manage.type = 'button';
            manage.addEventListener('click', () => { dismiss(); options.onManage(); });
            tools.append(manage);
        }
        const close = node('button', '✕', 'fma-close');
        close.type = 'button';
        close.setAttribute('aria-label', '关闭选择器');
        close.addEventListener('click', dismiss);
        tools.append(close);
        head.append(tools);
        sheet.append(head);

        const search = node('input', '', 'fma-search');
        search.type = 'search';
        search.placeholder = '搜索食物';
        search.setAttribute('aria-label', '搜索食物');
        sheet.append(search);

        const list = node('div', '', 'fp-picker-sheet-list');
        sheet.append(list);

        const foot = node('div', '', 'fp-picker-foot');
        const done = node('button', '选完了', 'fma-btn primary');
        done.type = 'button';
        done.addEventListener('click', () => {
            const foods = [...selected];
            dismiss();
            if (foods.length) onPick(foods);
        });
        foot.append(done);
        sheet.append(foot);

        pickerOverlay.append(sheet);
        document.body.append(pickerOverlay);
        // 记录弹窗还开着（body 已锁滚动），这里不动 overflow，只叠一层

        const categoryById = new Map((categories || []).map(category => [category.id, category]));
        // 最近吃过的排前面（last_eaten 为后端给的日期+进食时刻），只取十来个避免摊开
        const recent = candidates
            .filter(food => food.last_eaten)
            .sort((a, b) => b.last_eaten.localeCompare(a.last_eaten))
            .slice(0, 12);
        const selected = new Set();   // 已选食物，保持点选顺序
        // 树形分组：配置里的食物解析到本次候选上（过敏、已在这笔里的不在候选里，自然不显示），全空的组不画
        const candidateById = new Map(candidates.map(food => [food.id, food]));
        const groupTree = (options.groups || []).map(group => ({
            name: group.name,
            foods: (group.food_ids || []).map(id => candidateById.get(id)).filter(Boolean)
        })).filter(group => group.foods.length);
        const collapsed = new Set();   // 收起的组名：每次打开抽屉都从全部展开开始

        function toggle(food) {
            if (selected.has(food)) selected.delete(food);
            else selected.add(food);
        }

        // 搜索框还聚焦着（手机键盘还弹着）就把焦点收回抽屉：键盘不收走会挡住底部的「选完了」
        function releaseSearch() {
            if (document.activeElement === search) sheet.focus({ preventScroll: true });
        }

        function renderFoot() {
            done.textContent = selected.size ? `选完了（已选 ${selected.size} 样）` : '选完了';
        }

        function chipEl(food, pinned = false) {
            const emoji = categoryById.get(food.category_id)?.emoji;
            const chip = node('button', emoji ? `${emoji} ${food.name}` : food.name, 'fma-chip');
            chip.type = 'button';
            const sync = () => {
                const on = selected.has(food);
                chip.classList.toggle('active', on);
                chip.setAttribute('aria-pressed', String(on));
                renderFoot();
            };
            chip.addEventListener('click', () => {
                toggle(food);
                if (pinned) {
                    // 「已选」组的成员随取消而变，只能重画；保持滚动位置，焦点收回抽屉（被点的 chip 已随重画移除）
                    const top = list.scrollTop;
                    render();
                    list.scrollTop = top;
                    sheet.focus({ preventScroll: true });
                } else {
                    // 只翻转这一个 chip、不重建列表：位置不动，连着点不会点到隔壁
                    sync();
                }
                releaseSearch();
            });
            sync();
            return window.FoodBadge?.attach(chip, food) || chip;
        }

        function chipsEl(foods, pinned = false) {
            const group = node('div', '', 'fma-chips fp-picker-chips');
            foods.forEach(food => group.append(chipEl(food, pinned)));
            return group;
        }

        // 树节点：组标题是按钮，点一下收起/展开下面这组 chips；aria-expanded 跟着变，箭头由 CSS 画
        function treeGroupEl(group) {
            const toggle = node('button', group.name, 'fp-picker-group fp-tree-toggle');
            toggle.type = 'button';
            const children = chipsEl(group.foods);
            children.classList.add('fp-tree-children');
            const apply = () => {
                const open = !collapsed.has(group.name);
                toggle.setAttribute('aria-expanded', String(open));
                children.hidden = !open;
            };
            toggle.addEventListener('click', () => {
                if (collapsed.has(group.name)) collapsed.delete(group.name);
                else collapsed.add(group.name);
                apply();
                releaseSearch();
            });
            apply();
            return [toggle, children];
        }

        function matchedFoods() {
            const query = (search.value || '').trim().toLocaleLowerCase();
            if (!query) return [];
            return candidates.filter(food => food.name.toLocaleLowerCase().includes(query));
        }

        function render() {
            list.replaceChildren();
            const query = (search.value || '').trim().toLocaleLowerCase();
            // 空搜索：配置了分组就显示树，否则「最近吃过」；树上的食物都算"看得到"，不会重复钉进「已选」
            const tree = !query && groupTree.length;
            const shown = query ? matchedFoods() : (tree ? groupTree.flatMap(group => group.foods) : recent);
            // 当前列表里看不到的已选食物（搜出来选的、清掉搜索后又不在最近吃过里）钉在顶部，保证随时能取消
            const hiddenPicked = [...selected].filter(food => !shown.includes(food));
            if (hiddenPicked.length) {
                list.append(node('h3', '已选', 'fp-picker-group'));
                list.append(chipsEl(hiddenPicked, true));
            }
            if (!shown.length) {
                list.append(node('p', query ? '没有匹配的食物，可到辅食库添加。' : '搜索食物开始记录，或到辅食库添加。',
                    'fma-hint'));
                return;
            }
            if (tree) {
                groupTree.forEach(group => list.append(...treeGroupEl(group)));
                return;
            }
            if (!query) list.append(node('h3', '最近吃过', 'fp-picker-group'));
            // 搜索结果平时紧跟搜索框、不用标题；上面钉了「已选」时得隔开，不然看着像同一组
            else if (hiddenPicked.length) list.append(node('h3', '搜索结果', 'fp-picker-group'));
            list.append(chipsEl(shown));
        }

        function dismiss() {
            document.removeEventListener('keydown', escHandler);
            pickerOverlay.remove();
            options.onClose?.();
        }

        function escHandler(event) {
            if (event.key !== 'Escape') return;
            event.preventDefault();
            dismiss();
        }

        search.addEventListener('input', render);
        search.addEventListener('keydown', event => {
            if (event.key !== 'Enter') return;
            event.preventDefault();
            const first = matchedFoods()[0];
            if (!first) return;
            // 回车=点第一个 chip；顺手清空搜索，方便接着搜下一样
            toggle(first);
            search.value = '';
            render();
            releaseSearch();
        });
        // 焦点不一定落在搜索框上，Esc 挂在 document 上才关得掉
        document.addEventListener('keydown', escHandler);
        render();
        // 焦点给抽屉本身：Esc 能关、读屏焦点落进弹层，又不唤起键盘
        sheet.focus({ preventScroll: true });
    }

    // ---------- 常用食物分组的管理弹窗（「加一个食物」标题栏的「管理」） ----------
    // 叠在记录弹窗上（独立 overlay，不动 body 的滚动锁），挑食物复用 openFoodPicker（不带分组，免得绕回配置）。
    // 加进来的食物按品类建议归到对应 kind 的分组（主食/素菜/荤菜），没有落点的先记到「未分组」；
    // 点任何食物按钮都在它下面展开「放进哪一组」：组内、未分组同一套操作，组间挪动也是点一下

    const UNGROUPED = '未分组';
    const GROUP_LIMIT = 12;        // 与后端 PICKER_GROUP_LIMIT 一致

    function openGroupManager(context, { onSaved } = {}) {
        const categories = context.categories || [];
        const categoryById = new Map(categories.map(category => [category.id, category]));
        const foodById = new Map((context.foods || []).map(food => [food.id, food]));
        const saved = context.picker_groups || [];
        // 起点：已保存的分组；没配置过就是三个空的默认分组
        const groups = saved.map(group => ({ name: group.name, kind: group.kind ?? null, food_ids: [...group.food_ids] }));
        if (!groups.length) (context.picker_group_defaults || []).forEach(group => groups.push({ ...group }));
        const ungrouped = [];   // 加进来了但还没归组的食物
        let dirty = false;      // 有没保存的改动：关弹窗前先确认
        let moverId = null;     // 正在选「放进哪一组」的食物
        let adding = false;     // 头顶的挑食物抽屉开着：这时 Esc 归抽屉，本弹窗不跟着关

        // target：分组对象 / UNGROUPED / null（= 移除）。先从所有地方摘掉再放，一种食物只会出现在一处
        function place(id, target) {
            groups.forEach(group => { group.food_ids = group.food_ids.filter(value => value !== id); });
            const index = ungrouped.indexOf(id);
            if (index >= 0) ungrouped.splice(index, 1);
            if (target === UNGROUPED) ungrouped.push(id);
            else if (target) target.food_ids.push(id);
        }

        const overlay = node('div', '', 'fma-overlay fp-groups-overlay');
        overlay.addEventListener('click', event => {
            if (event.target === overlay) dismiss();
        });
        const sheet = node('div', '', 'fma-dialog fp-groups-sheet');
        sheet.setAttribute('role', 'dialog');
        sheet.setAttribute('aria-modal', 'true');
        sheet.tabIndex = -1;
        const head = node('div', '', 'fma-head');
        head.append(node('h2', '管理「加一个」里的食物', 'fma-title'));
        const close = node('button', '✕', 'fma-close');
        close.type = 'button';
        close.setAttribute('aria-label', '关闭');
        close.addEventListener('click', dismiss);
        head.append(close);
        sheet.append(head);
        const body = node('div', '', 'fp-groups-body');
        sheet.append(body);

        function closeSheet() {
            document.removeEventListener('keydown', escHandler);
            overlay.remove();
        }
        function dismiss() {
            if (adding) return;
            if (dirty && !window.confirm('分组的改动还没保存，确定关闭吗？')) return;
            closeSheet();
        }
        function escHandler(event) {
            if (event.key !== 'Escape') return;
            event.preventDefault();
            dismiss();
        }

        // 改了东西就整张重画，滚动位置留着；被点的元素随重画没了，焦点收回弹窗（键盘也随之收起）
        function rerender() {
            const top = sheet.scrollTop;
            render();
            sheet.scrollTop = top;
            // 「放进哪一组」多半展开在屏幕下方（点了靠下的食物）：把它滚进视野，别让家长找
            if (moverId !== null) body.querySelector('.fp-groups-mover')?.scrollIntoView({ block: 'nearest' });
            sheet.focus({ preventScroll: true });
        }

        function render() {
            body.replaceChildren();
            body.append(node('p',
                '这里配好后，「加一个食物」一打开就按分组显示；所有分组都是空的时，显示「最近吃过」。',
                'fma-hint'));
            const add = node('button', '＋ 添加食物', 'fma-btn');
            add.type = 'button';
            add.addEventListener('click', openAddDrawer);
            body.append(add);

            groups.forEach((group, index) => body.append(sectionEl(group.name, group.food_ids, () => {
                // 删除分组：里面的食物回到未分组，等家长再安排（点保存才生效）
                ungrouped.push(...group.food_ids);
                groups.splice(index, 1);
                moverId = null;
                dirty = true;
                rerender();
            })));
            if (ungrouped.length) body.append(sectionEl(UNGROUPED, ungrouped, null));
            body.append(newGroupEl());

            const save = node('button', '保存', 'fma-btn primary');
            save.type = 'button';
            save.addEventListener('click', async () => {
                // 未分组的食物不属于任何分组，保存后不会显示：先提醒一声，别让家长以为加上了
                if (ungrouped.length) {
                    const names = ungrouped.map(id => foodById.get(id)?.name).filter(Boolean).join('、');
                    if (!window.confirm(`还有 ${ungrouped.length} 样食物没放进分组，保存后不会显示：${names}。确定保存吗？`)) return;
                }
                try {
                    const result = await api('screening/settings', 'PUT', { picker_groups: groups });
                    // 记录弹窗手里的上下文同步成保存后的样子，重开抽屉画的就是新树
                    context.picker_groups = result.picker_groups;
                    toast('常用食物分组已保存');
                    dirty = false;
                    closeSheet();
                    onSaved?.();
                } catch (error) {
                    toast(`保存失败：${error.message}`);
                }
            });
            const clear = node('button', '清空（恢复成「最近吃过」）', 'fma-btn danger');
            clear.type = 'button';
            clear.addEventListener('click', () => {
                if (!ungrouped.length && !groups.some(group => group.food_ids.length)) return;
                const message = '清空后会恢复成主食、素菜、荤菜三个空分组，自己加的分组也会去掉；要点「保存」才生效。确定吗？';
                if (!window.confirm(message)) return;
                groups.splice(0, groups.length);
                (context.picker_group_defaults || []).forEach(group => groups.push({ ...group }));
                ungrouped.length = 0;
                moverId = null;
                dirty = true;
                rerender();
            });
            body.append(save, clear);
        }

        // 一组：标题（可删除）+ 食物 chips；正在选去处的食物，它的「放进哪一组」就展开在这组 chips 下面
        function sectionEl(title, ids, onDelete) {
            const section = node('div', '', 'fp-groups-section');
            const headRow = node('div', '', 'fp-groups-head');
            headRow.append(node('h3', title, 'fp-picker-group'));
            if (onDelete) {
                const del = node('button', '删除分组', 'fp-groups-del');
                del.type = 'button';
                del.addEventListener('click', onDelete);
                headRow.append(del);
            }
            section.append(headRow);
            const chips = node('div', '', 'fma-chips fp-picker-chips');
            ids.forEach(id => {
                const food = foodById.get(id);
                if (!food) return;   // 库里已经删了的食物画不出来，保存时后端会把它丢掉
                const emoji = categoryById.get(food.category_id)?.emoji;
                const chip = node('button', emoji ? `${emoji} ${food.name}` : food.name,
                    'fma-chip' + (moverId === id ? ' active' : ''));
                chip.type = 'button';
                chip.addEventListener('click', () => {
                    moverId = moverId === id ? null : id;
                    rerender();
                });
                chips.append(window.FoodBadge?.attach(chip, food) || chip);
            });
            section.append(chips);
            if (ids.includes(moverId)) section.append(moverEl(moverId));
            return section;
        }

        // 「把「苹果」放进：」—— 各分组 + 移除（移除 = 「加一个食物」里不再显示它，还想用就重新添加）
        function moverEl(id) {
            const food = foodById.get(id);
            const mover = node('div', '', 'fp-groups-mover');
            mover.append(node('span', `把「${food.name}」放进：`, 'fp-groups-mover-text'));
            groups.forEach(group => {
                const target = node('button', group.name, 'fma-btn');
                target.type = 'button';
                target.addEventListener('click', () => {
                    place(id, group);
                    moverId = null;
                    dirty = true;
                    rerender();
                });
                mover.append(target);
            });
            const remove = node('button', '移除', 'fma-btn danger');
            remove.type = 'button';
            remove.addEventListener('click', () => {
                place(id, null);
                moverId = null;
                dirty = true;
                rerender();
            });
            mover.append(remove);
            return mover;
        }

        function openAddDrawer() {
            // 已经在分组或未分组里的不再列出来（要挪组，在弹窗里点它就行）
            const taken = new Set(groups.flatMap(group => group.food_ids).concat(ungrouped));
            const candidates = (context.foods || []).filter(food =>
                food.status !== 'allergic' && !taken.has(food.id));
            if (!candidates.length) {
                toast('能加的食物都已经在分组里了');
                return;
            }
            adding = true;
            openFoodPicker(candidates, categories, foods => {
                // 按品类建议落组：有对应 kind 的分组就放进去，没有（或水果这类没建议的）先记到未分组
                foods.forEach(food => {
                    const target = groups.find(group => group.kind && group.kind === food.picker_kind);
                    if (target) target.food_ids.push(food.id);
                    else ungrouped.push(food.id);
                });
                dirty = true;
                rerender();
            }, {
                title: '添加食物',
                onClose: () => { adding = false; sheet.focus({ preventScroll: true }); }
            });
        }

        function newGroupEl() {
            const row = node('div', '', 'fp-groups-new');
            const input = node('input', '', 'fma-search');
            input.type = 'text';
            input.placeholder = '新分组名，如：水果';
            input.setAttribute('aria-label', '新分组名');
            input.maxLength = 12;   // 与后端 PICKER_GROUP_NAME_MAX 一致
            const add = node('button', '添加分组', 'fma-btn');
            add.type = 'button';
            function submit() {
                const name = (input.value || '').trim();
                if (!name) return;
                if (groups.length >= GROUP_LIMIT) {
                    toast(`分组最多 ${GROUP_LIMIT} 个`);
                    return;
                }
                if (groups.some(group => group.name === name)) {
                    toast(`已经有「${name}」这个分组了`);
                    return;
                }
                groups.push({ name, kind: null, food_ids: [] });
                moverId = null;
                dirty = true;
                rerender();
            }
            add.addEventListener('click', submit);
            input.addEventListener('keydown', event => {
                if (event.key !== 'Enter') return;
                event.preventDefault();
                submit();
            });
            row.append(input, add);
            return row;
        }

        render();
        document.addEventListener('keydown', escHandler);
        overlay.append(sheet);
        document.body.append(overlay);
        // 记录弹窗还开着（body 已锁滚动），这里不动 overflow，只叠一层；焦点给弹窗本身，不唤键盘
        sheet.focus({ preventScroll: true });
    }

    // ---------- 备餐弹窗 ----------

    async function open() {
        const dialog = openOverlay('备餐 · 分装与含量标定');
        const body = node('div', '', 'fp-body');
        dialog.append(body);
        try {
            await renderPrepBody(body);
        } catch (error) {
            body.append(node('p', `加载失败：${error.message}`, 'fma-hint'));
        }
    }

    async function renderPrepBody(body) {
        body.replaceChildren();
        const [overview, context] = await Promise.all([
            api('prep/overview'), api(`entries?date=${today()}`)
        ]);
        const active = (overview.batches || []).filter(batch => !batch.exhausted);
        const done = (overview.batches || []).filter(batch => batch.exhausted);
        body.append(node('p', '进行中的批次', 'fma-label'));
        const list = node('div', '', 'fp-batches');
        if (!active.length) {
            list.append(node('p', done.length
                ? '进行中的批次都吃完了，点下方按钮备新的一批。'
                : '还没有批次。点下方按钮登记：记份数，顺手标定“生肉多少克×分几份”。', 'fma-hint'));
        }
        active.forEach(batch => list.append(batchRow(batch, body)));
        body.append(list);

        // 已用完的批次默认收起：不占余量列表，只留修正/删除的清理入口
        if (done.length) {
            const details = document.createElement('details');
            details.className = 'fp-batches-done';
            const summary = document.createElement('summary');
            summary.textContent = `已用完的批次（${done.length}）`;
            details.append(summary);
            const doneList = node('div', '', 'fp-batches');
            done.forEach(batch => doneList.append(batchRow(batch, body)));
            details.append(doneList);
            body.append(details);
        }

        const add = node('button', '＋ 登记新批次', 'fma-btn primary fp-add-batch');
        add.type = 'button';
        add.addEventListener('click', () => openBatchForm(context));
        body.append(add);
    }

    function openBatchForm(context) {
        const dialog = openOverlay('登记新批次', () => { window.FoodPrep?.open(); });
        const body = node('div', '', 'fp-body');
        dialog.append(body);

        const state = { food: null, raw: '', portions: 8 };
        const form = node('div', '', 'fp-form');

        // 食物选择：搜索框联想，点击联想项即完成选择（排除过敏）
        const candidates = context.foods.filter(food => food.status !== 'allergic');
        const searchHost = node('div', '', 'fp-food-search');
        const search = node('input', '', 'fma-search');
        search.type = 'search';
        search.placeholder = '搜索食材，如：牛肉';
        search.setAttribute('aria-label', '搜索食材');
        const suggest = node('div', '', 'fp-suggest');
        suggest.hidden = true;

        function pick(food) {
            state.food = food;
            search.value = food.name;
            suggest.hidden = true;
            refreshHint();
        }

        function renderSuggest() {
            const query = (search.value || '').trim().toLocaleLowerCase();
            suggest.replaceChildren();
            if (!query) {
                suggest.hidden = true;
                return;
            }
            const matched = candidates.filter(food =>
                food.name.toLocaleLowerCase().includes(query));
            if (!matched.length) {
                suggest.append(node('p', '没有匹配的食材，可先去辅食库添加。', 'fma-hint'));
            } else {
                const group = node('div', '', 'fma-chips');
                matched.forEach(food => {
                    const category = (context.categories || []).find(row => row.id === food.category_id);
                    const chip = node('button', `${category?.emoji ? `${category.emoji} ` : ''}${food.name}`, 'fma-chip');
                    chip.type = 'button';
                    chip.addEventListener('click', () => pick(food));
                    group.append(chip);
                });
                suggest.append(group);
            }
            suggest.hidden = false;
        }

        search.addEventListener('input', renderSuggest);
        search.addEventListener('keydown', event => {
            if (event.key !== 'Enter') return;
            event.preventDefault();
            const query = (search.value || '').trim().toLocaleLowerCase();
            const matched = query ? candidates.filter(food =>
                food.name.toLocaleLowerCase().includes(query)) : [];
            if (matched[0]) pick(matched[0]);
        });
        searchHost.append(search, suggest);
        form.append(searchHost);

        const rawLabel = node('label', '', 'fp-field');
        rawLabel.append(node('span', '生肉/生菜总克数（选填）', 'fma-label'));
        const rawInput = node('input', '', 'fma-scope-date');
        rawInput.type = 'number';
        rawInput.min = '0';
        rawInput.placeholder = '如 150';
        rawInput.addEventListener('input', () => {
            state.raw = rawInput.value;
            refreshHint();
        });
        rawLabel.append(rawInput);
        form.append(rawLabel);

        const portionLabel = node('label', '', 'fp-field');
        portionLabel.append(node('span', '分成几份', 'fma-label'));
        portionLabel.append(stepper(() => state.portions, value => {
            state.portions = value;
            refreshHint();
        }, 1, 50, 1, value => `${value}份`));
        form.append(portionLabel);

        const hint = node('p', '', 'fma-hint');
        function refreshHint() {
            const grams = Number(state.raw);
            if (!state.food) {
                hint.textContent = '输入食材名搜索并点选联想项；填了克数会自动算出每份含量。';
            } else if (!grams) {
                hint.textContent = `已选：${state.food.name}。填了克数会自动算出每份含量；不填则只记份数。`;
            } else {
                hint.textContent = `已选：${state.food.name} · 每份约含 ${Math.round(grams * 10 / state.portions) / 10}g`;
            }
        }
        refreshHint();
        form.append(hint);

        const save = node('button', '登记批次', 'fma-btn primary');
        save.type = 'button';
        save.addEventListener('click', async () => {
            if (!state.food) {
                toast('请先搜索并选择食材');
                search.focus();
                return;
            }
            try {
                await api('prep/batches', 'POST', {
                    food_id: state.food.id,
                    raw_grams: Number(state.raw) || undefined,
                    portions: state.portions
                });
                toast(`已登记：${state.food.name} ${state.portions}份`);
                closePanel(); // onClose 会重新打开批次列表
                window.FoodBanner?.refresh?.();
            } catch (error) {
                toast(`登记失败：${error.message}`);
            }
        });
        form.append(save);
        body.append(form);
    }

    function batchRow(batch, body) {
        const row = node('div', '', 'fp-batch-row' + (batch.low ? ' low' : ''));
        row.append(node('span', `${batch.emoji} ${batch.food_name}`, 'fp-batch-name'));
        const meta = batch.exhausted
            ? `已用完（共${batch.portions_total}份）`
            : batch.grams_per_portion
                ? `剩${batch.portions_left}/${batch.portions_total}份 · ${batch.grams_per_portion}g/份`
                : `剩${batch.portions_left}/${batch.portions_total}份`;
        const forecast = batch.exhausted
            ? ' · 该备新批次了'
            : batch.daily
                ? ` · 计划每天${batch.daily}份`
                    + (batch.days_left == null ? '' : ` · 够吃${batch.days_left}天`)
                : '';
        const warn = (batch.days_left != null && batch.days_left <= 1) || batch.low || batch.exhausted ? '⚠️ ' : '';
        row.append(node('span', warn + meta + forecast, 'fp-batch-meta'));
        const fix = node('button', '修正', 'fma-btn');
        fix.type = 'button';
        fix.addEventListener('click', () => {
            const input = node('input', '', 'fma-scope-date');
            input.type = 'number';
            input.min = '0';
            input.max = String(batch.portions_total);
            input.value = String(batch.portions_left);
            const ok = node('button', '确定', 'fma-btn primary');
            ok.type = 'button';
            ok.addEventListener('click', async () => {
                try {
                    await api(`prep/batches/${batch.id}`, 'PUT', { portions_left: Number(input.value) });
                    await renderPrepBody(body);
                    window.FoodBanner?.refresh?.();
                } catch (error) {
                    toast(`修正失败：${error.message}`);
                }
            });
            row.replaceChildren(node('span', `${batch.food_name} 剩余份数`, 'fp-batch-name'), input, ok);
        });
        const del = node('button', '删除', 'fma-btn danger');
        del.type = 'button';
        del.addEventListener('click', async () => {
            if (!window.confirm(`删除「${batch.food_name}」这个批次？已记录的克数不受影响。`)) return;
            try {
                await api(`prep/batches/${batch.id}`, 'DELETE');
                toast('批次已删除');
                await renderPrepBody(body);
                window.FoodBanner?.refresh?.();
            } catch (error) {
                toast(`删除失败：${error.message}`);
            }
        });
        row.append(fix, del);
        return row;
    }

    // ---------- 记录面板（按笔） ----------

    async function recordSheet(dateValue = today()) {
        const dialog = openOverlay('记一笔辅食');
        const body = node('div', '', 'fp-body');
        dialog.append(body);
        try {
            await renderSheetBody(body, dateValue);
        } catch (error) {
            body.append(node('p', `加载失败：${error.message}`, 'fma-hint'));
        }
    }

    async function renderSheetBody(body, dateValue) {
        const [context, overview, bannerData] = await Promise.all([
            api(`entries?date=${dateValue}`), api('prep/overview'),
            fetch('/api/screening/banner', { cache: 'no-store' }).then(response => response.json())
        ]);
        // 状态：time=这笔的进食时间（主输入）；editing=正在编辑的已有笔（null=新记一笔）
        const state = { time: nowTime(), editing: null };
        let addedRows = new Map();   // ＋加一个/计划带入的行：切换笔时清空
        // 批次按食物聚合：只要有批次（含已用完）就按份记；余量提示汇总全部批次，
        // 每份克数取还有余量的批次（多批不同含量给区间），不再误取最老的用完批次
        const batchByFood = {};
        (overview.batches || []).forEach(batch => {
            const info = batchByFood[batch.food_id]
                || (batchByFood[batch.food_id] = { left: 0, grams: [] });
            info.left += batch.portions_left || 0;
            if (batch.portions_left > 0 && batch.grams_per_portion
                && !info.grams.includes(batch.grams_per_portion)) {
                info.grams.push(batch.grams_per_portion);
            }
        });

        const occasions = context.occasions || [];
        const slotOf = () => window.MealConfig?.slotForTime(state.time) || 'lunch';
        const slotLabel = () => window.MealConfig?.labels?.[slotOf()] || '';

        // 计划托盘候选：时间所属槽内、计划里还没吃的菜（已带入/已在笔里的不算）
        function trayItems() {
            const slot = slotOf();
            const inRows = new Set(currentDishes().map(dish => dish.foodId));
            return (bannerData.items || []).filter(item => {
                if (['due', 'upcoming'].includes(item.kind)) return false;
                if ((item.eaten_meals || []).includes(slot)) return false;
                if (!(window.FoodMenu?.mealsOf(item.meal) || []).includes(slot)) return false;
                return !inRows.has(item.food_id);
            });
        }

        // 这笔的行 = 已有笔的条目 ∪ 带入/加进来的行
        function currentDishes() {
            const rows = [];
            const seen = new Set();
            (state.editing ? state.editing.entries : []).forEach(entry => {
                if (seen.has(entry.food_id)) return;
                seen.add(entry.food_id);
                rows.push({
                    foodId: entry.food_id, name: entry.food_name, tag: '', position: 0,
                    entryId: entry.id, amount: entry.amount,
                    rating: entry.rating || null, note: entry.note || '',
                    mode: 'keep', newItem: false
                });
            });
            addedRows.forEach(dish => {
                if (seen.has(dish.foodId)) return;
                seen.add(dish.foodId);
                rows.push(dish);
            });
            return rows;
        }

        function occasionChipLabel(occasion, index) {
            const names = occasion.entries.map(row => row.food_name);
            const summary = names.length <= 2 ? names.join('、') : `${names[0]}、${names[1]}等${names.length}样`;
            return `${ordinalBadge(index + 1)} ${occasion.time} · ${summary}`;
        }

        const mealHost = node('div', '', 'fp-meal-host');
        const trayHost = node('div', '', 'fp-plan-tray');
        const rowsHost = node('div', '', 'fp-rows');
        body.replaceChildren(mealHost, trayHost, rowsHost);

        // 时间输入只在打开弹窗时建一次；change 只更新状态、槽标签文字和托盘，
        // 绝不重建头部 DOM——原生时间选择器（尤其 iPad 轮盘）选完小时就提交一次
        // change，此时替换输入框会把选择器整个关掉，分钟来不及选
        const timeLabel = node('label', '', 'fp-time');
        timeLabel.append(node('span', '这餐几点'));
        const timeInput = document.createElement('input');
        timeInput.type = 'time';
        timeInput.className = 'form-input';
        timeInput.value = state.time;
        timeLabel.append(timeInput);
        const slotTag = node('span', '', 'fp-slot-tag');
        const chipsHost = node('div', '', 'fma-chips fp-occasion-chips');
        mealHost.replaceChildren(timeLabel, slotTag, chipsHost);

        timeInput.addEventListener('change', () => {
            if (timeInput.value) state.time = timeInput.value;
            slotTag.textContent = slotLabel();
            renderTray();
        });

        function renderHead() {
            timeInput.value = state.time;
            slotTag.textContent = slotLabel();
            chipsHost.replaceChildren();
            occasions.forEach((occasion, index) => {
                const chip = node('button', occasionChipLabel(occasion, index),
                    'fma-chip' + (state.editing === occasion ? ' active' : ''));
                chip.type = 'button';
                chip.addEventListener('click', () => {
                    if (state.editing === occasion) return;
                    state.editing = occasion;
                    state.time = occasion.time;
                    addedRows = new Map();
                    renderHead();
                    renderTray();
                    renderRows();
                });
                chipsHost.append(chip);
            });
            const fresh = node('button', '＋ 新记一笔',
                'fma-chip' + (state.editing === null ? ' active' : ''));
            fresh.type = 'button';
            fresh.addEventListener('click', () => {
                if (state.editing === null) return;
                state.editing = null;
                state.time = nowTime();
                addedRows = new Map();
                renderHead();
                renderTray();
                renderRows();
            });
            chipsHost.append(fresh);
        }

        function renderTray() {
            const items = trayItems();
            trayHost.replaceChildren();
            if (!items.length) {
                trayHost.hidden = true;
                return;
            }
            const names = items.map(item => item.food).join('、');
            const label = node('span',
                `今天的计划${slotLabel() ? `（${slotLabel()}）` : ''}：${names}`, 'fp-plan-tray-text');
            const bring = node('button', '带入', 'fma-btn');
            bring.type = 'button';
            bring.addEventListener('click', () => {
                items.forEach(item => {
                    addedRows.set(item.food_id, {
                        foodId: item.food_id, name: item.food,
                        tag: (item.kind === 'screening' || item.kind === 'planned') ? `🧪 ${item.text}` : '',
                        position: item.position, entryId: null, amount: null,
                        rating: null, note: '',
                        plannedPortions: item.portions ?? null,
                        gramDefault: item.gram_default ?? null,
                        mode: item.kind === 'planned' ? 'start' : 'keep',
                        newItem: item.kind === 'planned'
                    });
                });
                renderTray();
                renderRows();
            });
            trayHost.append(label, bring);
            trayHost.hidden = false;
        }

        function renderRows() {
            rowsHost.replaceChildren();
            const rows = currentDishes();
            rows.forEach(dish => rowsHost.append(dishRowEl(dish)));

            // ＋加一个 → 二层抽屉。配置了常用食物分组时交给抽屉按树形显示；「管理」保存后带着新配置重开
            function openAddPicker() {
                const candidates = context.foods.filter(food =>
                    food.status !== 'allergic' && !currentDishes().some(dish => dish.foodId === food.id));
                openFoodPicker(candidates, context.categories || [], foods => {
                    foods.forEach(food => {
                        // 同科已有通过排敏的食物不用单独排敏，但照常进入观察：直接加即开始排敏（第 1 天）
                        const halfNew = food.status === 'untouched' && !!food.family_passed;
                        addedRows.set(food.id, {
                            foodId: food.id, name: food.name,
                            tag: halfNew ? `🧪 第1天/${food.observe_days}天` : '',
                            position: food.position || 0,
                            entryId: null, amount: null, rating: null, note: '',
                            mode: halfNew ? 'start' : 'keep', newItem: halfNew
                        });
                    });
                    renderTray();
                    renderRows();
                }, {
                    groups: context.picker_groups,
                    onManage: () => openGroupManager(context, { onSaved: openAddPicker })
                });
            }

            const add = node('button', '＋ 加一个', 'fp-add');
            add.type = 'button';
            add.addEventListener('click', openAddPicker);
            rowsHost.append(add);

            function dishRowEl(dish) {
                const row = node('div', '', 'fp-row');
                const name = node('button', '', 'fp-row-name');
                name.type = 'button';
                name.append(node('span', dish.name));
                if (dish.tag) name.append(node('small', dish.tag));
                row.append(name);
                // 剩量提示并入名字列，控件区（步进器+⚠️）整组换行，避免⚠️被单独挤到下一行
                const controls = node('div', '', 'fp-row-controls');
                const batch = batchByFood[dish.foodId];
                if (batch) {
                    const gramText = !batch.grams.length ? ''
                        : batch.grams.length === 1 ? ` · ${batch.grams[0]}g/份`
                        : ` · ${Math.min(...batch.grams)}~${Math.max(...batch.grams)}g/份`;
                    name.append(node('small',
                        batch.left ? `剩${batch.left}份${gramText}` : `已吃完，备新批次按新含量折算`, 'fp-row-hint'));
                }
                const stateRow = { value: dish.amount };
                if (batch) {
                    let portion = portionOf(dish.amount);
                    if (portion === null) {
                        portion = window.FoodMenu?.portionsFor(dish.plannedPortions, slotOf()) ?? 1;
                    }
                    stateRow.value = `${portion}份`;
                    controls.append(stepper(
                        () => portion,
                        value => { portion = value; stateRow.value = `${value}份`; },
                        0, 4, 0.5, value => value ? `${value}份` : '不吃'
                    ));
                } else if (dish.gramDefault != null) {
                    // 干粉主食按克直记：默认 6g，克数直接入克数账本
                    let gram = gramOf(dish.amount)
                        ?? window.FoodMenu?.portionsFor(dish.plannedPortions, slotOf())
                        ?? dish.gramDefault;
                    stateRow.value = `${gram}g`;
                    controls.append(stepper(
                        () => gram,
                        value => { gram = value; stateRow.value = `${value}g`; },
                        2, 30, 1, value => `${value}g`
                    ));
                } else {
                    const select = node('select', '', 'fma-scope-date');
                    PRESETS.forEach(value => {
                        const option = node('option', value);
                        option.value = value;
                        select.append(option);
                    });
                    if (dish.amount && !PRESETS.includes(dish.amount)) {
                        const option = node('option', dish.amount);
                        option.value = dish.amount;
                        select.append(option);
                    }
                    select.value = dish.amount && (PRESETS.includes(dish.amount) || dish.amount)
                        ? dish.amount
                        : PRESETS[Math.min(Math.max(dish.position || 1, 1), 4) - 1];
                    stateRow.value = select.value;
                    select.addEventListener('change', () => { stateRow.value = select.value; });
                    controls.append(select);
                }
                row.append(controls);
                const react = node('button', '⚠️', 'fma-btn');
                react.type = 'button';
                react.setAttribute('aria-label', `记录${dish.name}的反应`);
                react.addEventListener('click', () => {
                    window.FoodBanner?.openFoodDialog({
                        food_id: dish.foodId, food: dish.name,
                        kind: dish.newItem ? 'planned' : 'normal',
                        position: dish.position || 1,
                        meal: slotOf(), amount: row._amount()
                    });
                });
                controls.append(react);
                row._dish = dish;
                row._amount = () => stateRow.value;
                return row;
            }
        }

        renderHead();
        renderTray();
        renderRows();

        const save = node('button', '保存这笔', 'fma-btn primary');
        save.type = 'button';
        save.addEventListener('click', async () => {
            const timeValue = state.time;
            if (!timeValue) {
                toast('请先填这餐几点吃的');
                return;
            }
            const rowEls = [...body.querySelectorAll('.fp-row')];
            // 0/不吃/空 = 没吃；份数与克数分别判（'7g' 不是份数，不能因 Number(null)===0 误判为零）
            function amountKept(amount) {
                if (amount === '不吃' || amount === '') return false;
                const portion = portionOf(amount);
                if (portion !== null) return portion > 0;
                const grams = gramOf(amount);
                if (grams !== null) return grams > 0;
                return true;
            }
            const selected = rowEls.filter(row => amountKept(row._amount()));
            // 已有笔的行全部在列：拨到 0/不吃 = 这笔里真的删掉它；整笔全 0 = 删除这笔
            if (!selected.length) {
                if (state.editing) {
                    if (!window.confirm('这笔全部拨 0，保存后整笔删除。确定吗？')) return;
                } else {
                    toast('先加个菜或从计划里带入，再保存');
                    return;
                }
            }
            // 这笔里第一次吃的（计划带来的新食物、＋加一个的半新食材）一起过一遍搭配把关；家长取消就不保存
            const starters = selected.map(row => row._dish)
                .filter(dish => dish.newItem || dish.mode === 'start')
                .map(dish => ({ id: dish.foodId, name: dish.name, strict: false }));
            if (starters.length && !(await window.confirmScreeningStart?.(starters, dateValue))) return;
            const entries = [];
            for (const row of selected) {
                const dish = row._dish;
                entries.push({
                    id: dish.entryId || undefined,
                    food_id: dish.foodId, amount: row._amount(),
                    rating: dish.rating || null, note: dish.note || '',
                    mode: dish.mode || 'keep'
                });
            }
            try {
                await api('meals', 'POST', {
                    date: dateValue, time: timeValue,
                    revision: context.day_revision,
                    ids: state.editing ? state.editing.entries.map(row => row.id) : [],
                    entries
                });
                closePanel();
                toast(entries.length ? `已记录 ${timeValue} 这笔：${entries.length}样` : `已删除 ${timeValue} 这笔`);
                window.fetchRecords?.();
                window.FoodBanner?.refresh?.();
            } catch (error) {
                toast(`保存失败：${error.message}`);
            }
        });
        body.append(save);
        body.append(node('p', '备餐食物按份记、自动扣库存；其余按勺/碗。⚠️ 记反应。', 'fma-hint'));
    }

    // ---------- 通用步进器（复用 .amount-control 样式） ----------

    function stepper(get, set, min, max, step, format) {
        const control = node('div', '', 'amount-control fp-stepper');
        const minus = node('button', '−', 'amount-btn');
        minus.type = 'button';
        const value = node('span', format(get()), 'fp-stepper-value');
        const plus = node('button', '+', 'amount-btn');
        plus.type = 'button';
        minus.addEventListener('click', () => {
            if (get() - step < min) return;
            set(Math.round((get() - step) * 10) / 10);
            value.textContent = format(get());
        });
        plus.addEventListener('click', () => {
            if (get() + step > max) return;
            set(Math.round((get() + step) * 10) / 10);
            value.textContent = format(get());
        });
        control.append(minus, value, plus);
        return control;
    }

    // ---------- 启动 ----------

    document.querySelector('[data-prep-open]')?.addEventListener('click', open);

    window.FoodPrep = { open, recordSheet };
})();
