(() => {
    'use strict';

    const PANEL = 'chatgpt-limpieza-local';
    const KEEP_RECENT = 50;

    if (location.hostname !== 'chatgpt.com') {
        return alert('Ejecuta el código en chatgpt.com');
    }
    if (document.getElementById(PANEL)) {
        return alert('El gestor ya está abierto');
    }

    const sleep = ms => new Promise(r => setTimeout(r, ms));
    const clean = s => String(s || '').replace(/\s+/g, ' ').trim();
    const idOf = path => path.match(/^\/c\/([a-f0-9-]{20,})\/?$/i)?.[1];
    const visible = e =>
        e && e.isConnected &&
        e.getClientRects().length > 0 &&
        getComputedStyle(e).visibility !== 'hidden';
    const find = (sel, root = document) =>
        [...root.querySelectorAll(sel)].filter(visible);
    const unique = items => (items.length === 1 ? items[0] : null);

    const PIN_HEADING = /pinned|fijad|anclad/i;
    const UNPIN_ITEM = /unpin|desfij|desancl|quitar.*(fij|ancl)/i;
    const PIN_ITEM = /^(pin|fijar|anclar)\b/i;
    const DELETE_RE = /^(eliminar|borrar|delete|remove)\b/i;
    const CANCEL_RE = /cancel/i;

    let chats = new Map();
    let keep = new Map();
    let remove = [];
    let running = false;
    let stopped = false;

    // ---------- Lectura de la barra lateral ----------

    function isPinnedDom(a) {
        const hasPinTestId = [...a.querySelectorAll('[data-testid]')].some(e =>
            /(^|[-_])pin(ned)?($|[-_])/i.test(e.dataset.testid)
        );
        if (hasPinTestId) return true;

        const root = a.closest('nav, aside') || document.body;
        for (let el = a; el && el !== root; el = el.parentElement) {
            for (let s = el.previousElementSibling; s; s = s.previousElementSibling) {
                if (s.tagName === 'A' || s.querySelector('a[href]')) continue;
                const t = clean(s.innerText);
                if (t && t.length <= 40) return PIN_HEADING.test(t);
            }
        }
        return false;
    }

    function scan() {
        const result = new Map();
        const current = idOf(location.pathname);

        document.querySelectorAll('nav a[href], aside a[href]').forEach(a => {
            const id = idOf(a.pathname);
            const title = clean(a.innerText);

            if (!id || !title || !visible(a)) return;
            if (a.origin !== location.origin) return;

            const pinned = isPinnedDom(a);

            if (result.has(id)) {
                if (pinned) result.get(id).pinned = true;
                return;
            }
            result.set(id, { id, title, a, pinned, current: id === current });
        });

        return result;
    }

    function scroller(el) {
        for (let p = el && el.parentElement; p; p = p.parentElement) {
            const s = getComputedStyle(p);
            if (/(auto|scroll)/.test(s.overflowY) && p.scrollHeight > p.clientHeight) {
                return p;
            }
        }
        return null;
    }

    function sidebarScroller() {
        const a = document.querySelector(
            'nav a[href*="/c/"], aside a[href*="/c/"]'
        );
        return scroller(a);
    }

    function buildPlan() {
        const list = [...chats.values()];
        keep = new Map();

        for (const c of list) {
            if (c.current) keep.set(c.id, 'Conversación actual');
            else if (c.pinned) keep.set(c.id, 'Fijada');
        }

        let recent = 0;
        for (const c of list) {
            if (c.pinned) continue;
            if (recent < KEEP_RECENT) {
                recent++;
                if (!keep.has(c.id)) keep.set(c.id, `Reciente (#${recent})`);
            }
        }

        remove = list.filter(c => !keep.has(c.id));
    }

    async function waitFor(fn, timeout = 5000, what = 'Elemento') {
        const end = Date.now() + timeout;
        while (Date.now() < end) {
            const r = fn();
            if (r) return r;
            await sleep(100);
        }
        throw new Error(`${what} no encontrado`);
    }

    // Busca un chat por ID; si no está en el DOM, recorre la barra lateral
    async function locate(id) {
        let c = scan().get(id);
        if (c) return c;

        const box = sidebarScroller();
        if (!box) return null;

        for (const p of [0, 0.2, 0.4, 0.6, 0.8, 1]) {
            box.scrollTop = (box.scrollHeight - box.clientHeight) * p;
            await sleep(500);
            c = scan().get(id);
            if (c) return c;
        }
        return null;
    }

    // ---------- Botón de opciones (tres puntos) ----------

    const BTN_SEL = 'button[data-testid$="-options"], button[aria-haspopup="menu"]';

    function chatIdsIn(el) {
        const ids = new Set();
        const links = [...el.querySelectorAll('a[href]')];
        if (el.tagName === 'A') links.push(el);
        for (const l of links) {
            const id = idOf(l.pathname);
            if (id) ids.add(id);
        }
        return ids;
    }

    function findOptionsButton(chat) {
        const a = chat.a;

        const testids = [];
        if (a.dataset.testid) testids.push(`${a.dataset.testid}-options`);
        testids.push(`history-item-${chat.id}-options`);

        for (const t of testids) {
            const b = document.querySelector(`[data-testid="${t}"]`);
            if (!b) continue;
            for (let el = b; el && el !== document.body; el = el.parentElement) {
                const ids = chatIdsIn(el);
                if (ids.size > 1) break;
                if (ids.has(chat.id)) return b;
            }
        }

        for (let el = a; el && el !== document.body; el = el.parentElement) {
            const ids = chatIdsIn(el);
            if (ids.size > 1) break;
            const b = el.querySelector(BTN_SEL);
            if (b) return b;
        }
        return null;
    }

    function hover(el) {
        for (const type of ['pointerover', 'pointerenter', 'mouseover', 'mouseenter', 'mousemove']) {
            el.dispatchEvent(new MouseEvent(type, { bubbles: true, view: window }));
        }
    }

    const describe = els => els.length
        ? els.map(e =>
            `[testid=${e.dataset.testid || '-'} | ${clean(e.innerText) || e.getAttribute('aria-label') || '-'}]`
          ).join(' ')
        : 'ninguno';

    function diagnose(chat) {
        const box = chat.a.parentElement || chat.a;
        return `Enlace testid=${chat.a.dataset.testid || '-'}. Botones en la fila: ` +
            describe([...box.querySelectorAll('button')]);
    }

    // ---------- Opción "Eliminar" y confirmación ----------

    function findDeleteOption(menu) {
        const items = find('[role="menuitem"]', menu);

        const byId = items.filter(e => /delete/i.test(e.dataset.testid || ''));
        if (byId.length === 1) return byId[0];

        return unique(items.filter(e => DELETE_RE.test(clean(e.innerText))));
    }

    function findConfirmButton(dialog) {
        const btns = find('button', dialog).filter(b => !b.disabled);
        const cands = btns.filter(b => {
            const text = clean(b.innerText);
            if (CANCEL_RE.test(text)) return false;
            return /confirm|delete/i.test(b.dataset.testid || '') || DELETE_RE.test(text);
        });
        return unique(cands);
    }

    // ---------- Interfaz ----------

    const host = document.createElement('div');
    host.id = PANEL;
    host.style.cssText = `
        position: fixed; top: 70px; right: 20px;
        width: min(460px, calc(100vw - 40px));
        z-index: 2147483000;
    `;
    document.body.appendChild(host);

    const ui = host.attachShadow({ mode: 'open' });

    ui.innerHTML = `
        <style>
            * { box-sizing: border-box; }
            section {
                background: #202124; color: white; padding: 15px;
                border: 1px solid #666; border-radius: 12px;
                font: 14px system-ui, sans-serif;
                box-shadow: 0 8px 30px #0006;
                max-height: 90vh; overflow-y: auto;
            }
            h3 { margin: 0 0 10px; }
            button {
                font: inherit; background: #383838; color: white;
                border: 1px solid #666; padding: 8px; border-radius: 5px;
                margin: 3px; cursor: pointer;
            }
            button:disabled { opacity: .4; cursor: default; }
            #delete { background: #a52b2b; }
            summary { cursor: pointer; font-weight: 600; margin: 8px 0; }
            .list {
                max-height: 25vh; overflow-y: auto;
                border-top: 1px solid #555; border-bottom: 1px solid #555;
            }
            .row { display: flex; gap: 8px; padding: 5px 4px; font-size: 13px; overflow-wrap: anywhere; }
            .tag { color: #8ab4f8; white-space: nowrap; font-size: 12px; }
            #summary { color: #ccc; font-size: 13px; }
            #status { color: #ccc; white-space: pre-wrap; font-size: 12px; margin-top: 10px; }
        </style>

        <section>
            <h3>Limpieza de conversaciones</h3>

            <button id="load">1. Cargar todo el historial</button>
            <button id="scan">2. Analizar</button>

            <p id="summary"></p>

            <details open>
                <summary id="keepTitle"></summary>
                <div id="keepList" class="list"></div>
            </details>

            <details>
                <summary id="delTitle"></summary>
                <div id="delList" class="list"></div>
            </details>

            <button id="delete">3. Eliminar</button>
            <button id="stop">Detener</button>
            <button id="close">Cerrar</button>

            <div id="status"></div>
        </section>
    `;

    const $ = id => ui.getElementById(id);
    const status = m => { $('status').textContent = m; };

    function fillList(box, items) {
        box.replaceChildren();
        for (const [title, tag] of items) {
            const row = document.createElement('div');
            row.className = 'row';
            const t = document.createElement('span');
            t.textContent = title;
            row.append(t);
            if (tag) {
                const g = document.createElement('span');
                g.className = 'tag';
                g.textContent = tag;
                row.append(g);
            }
            box.append(row);
        }
    }

    function render() {
        fillList($('keepList'),
            [...chats.values()]
                .filter(c => keep.has(c.id))
                .map(c => [c.title, keep.get(c.id)]));
        fillList($('delList'), remove.map(c => [c.title, '']));

        $('keepTitle').textContent = `Se conservarán (${keep.size})`;
        $('delTitle').textContent = `Se eliminarán (${remove.length})`;
        $('summary').textContent =
            `${chats.size} conversaciones cargadas. Se conservan las ` +
            `${KEEP_RECENT} más recientes (sin contar fijadas), las fijadas y la actual.`;

        $('delete').textContent = `3. Eliminar ${remove.length} conversaciones`;
        $('delete').disabled = running || !remove.length;
        $('load').disabled = running;
        $('scan').disabled = running;
        $('close').disabled = running;
        $('stop').disabled = !running;
    }

    function refresh() {
        chats = scan();
        buildPlan();
        render();
    }

    function checkStop() {
        if (stopped) throw new Error('Proceso detenido');
    }

    // ---------- Cargar historial (scroll automático) ----------

    async function loadAll() {
        running = true;
        stopped = false;
        render();

        let msg = '';
        try {
            const box = sidebarScroller();
            if (!box) throw new Error('No encontré la barra lateral. Ábrela e inténtalo de nuevo.');

            let last = -1;
            let same = 0;
            while (same < 3) {
                checkStop();
                box.scrollTop = box.scrollHeight;
                await sleep(1200);
                const n = scan().size;
                status(`Cargando historial... ${n} conversaciones`);
                if (n === last) same++;
                else { same = 0; last = n; }
            }
            box.scrollTop = 0;
            msg = 'Historial cargado. Revisa las listas antes de eliminar.';
        } catch (e) {
            msg = e.message;
        } finally {
            running = false;
            refresh();
            status(msg);
        }
    }

    // ---------- Borrado ----------

    const getMenu = () => unique(find('[role="menu"]'));
    const getDialogs = () => find('[role="dialog"], [role="alertdialog"]');
    const lastDialog = () => {
        const d = getDialogs();
        return d.length ? d[d.length - 1] : null;
    };

    async function closeMenu() {
        (document.activeElement || document).dispatchEvent(
            new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true })
        );
        await waitFor(() => find('[role="menu"]').length === 0, 3000, 'Cierre del menú');
    }

    // Devuelve 'deleted' o 'pinned'
    async function deleteChat(target) {
        checkStop();

        if (find('[role="menu"]').length || getDialogs().length) {
            throw new Error('Hay un menú o diálogo abierto');
        }

        const chat = await locate(target.id);
        if (!chat) {
            throw new Error(
                `El chat no aparece en la barra lateral: "${target.title}" (${target.id}). ` +
                `Pulsa "Cargar todo el historial" y "Analizar" otra vez.`
            );
        }
        if (chat.current || idOf(location.pathname) === target.id) {
            throw new Error('Conversación actual protegida');
        }

        chat.a.scrollIntoView({ block: 'center' });
        await sleep(300);
        hover(chat.a);
        await sleep(200);

        let button;
        try {
            button = await waitFor(() => findOptionsButton(chat), 3000, 'Botón de opciones');
        } catch (e) {
            throw new Error(
                `Botón de opciones de "${chat.title}" no encontrado.\n` + diagnose(chat)
            );
        }
        checkStop();

        hover(button);
        button.click();
        await sleep(350);

        if (!getMenu()) {
            const opts = { bubbles: true, button: 0, pointerType: 'mouse', isPrimary: true };
            button.dispatchEvent(new PointerEvent('pointerdown', opts));
            button.dispatchEvent(new PointerEvent('pointerup', opts));
        }

        const menu = await waitFor(getMenu, 5000, 'Menú de opciones');
        const controls = button.getAttribute('aria-controls');
        if (controls && menu.id !== controls) {
            throw new Error('No se pudo verificar el menú');
        }

        // Verificación extra de "fijada" usando el propio menú
        const menuItems = find('[role="menuitem"]', menu);
        const items = menuItems.map(e => clean(e.innerText));
        if (items.some(t => UNPIN_ITEM.test(t))) {
            await closeMenu();
            return 'pinned';
        }
        if (!items.some(t => PIN_ITEM.test(t))) {
            throw new Error(
                'No se pudo comprobar si la conversación está fijada ' +
                '(opciones del menú: ' + items.join(' | ') + ')'
            );
        }

        let deleteOption;
        try {
            deleteOption = await waitFor(() => findDeleteOption(menu), 3000, 'Opción "Eliminar"');
        } catch (e) {
            throw new Error(
                'Opción "Eliminar" no encontrada. Opciones del menú: ' + describe(menuItems)
            );
        }
        checkStop();
        deleteOption.click();

        const dialog = await waitFor(lastDialog, 5000, 'Diálogo de confirmación');

        // Acepta título completo o truncado
        const dtext = clean(dialog.innerText);
        const probe = chat.title.slice(0, 25);
        if (!dtext.includes(chat.title) && !dtext.includes(probe)) {
            throw new Error(
                `El diálogo no muestra el título esperado ("${chat.title}"). ` +
                `Texto del diálogo: ${dtext.slice(0, 150)}`
            );
        }

        let confirmButton;
        try {
            confirmButton = await waitFor(() => findConfirmButton(dialog), 3000, 'Botón de confirmar');
        } catch (e) {
            throw new Error(
                'Botón de confirmar no encontrado. Botones del diálogo: ' +
                describe(find('button', dialog))
            );
        }
        checkStop();

        if (idOf(location.pathname) === target.id) {
            throw new Error('Conversación actual protegida');
        }

        confirmButton.click();

        await waitFor(() =>
            !visible(dialog) &&
            ![...document.querySelectorAll('nav a[href], aside a[href]')]
                .some(a => idOf(a.pathname) === target.id),
            8000,
            'Confirmación del borrado'
        );

        await sleep(700);
        return 'deleted';
    }

    async function runDelete() {
        if (running || !remove.length) return;

        const targets = [...remove];

        if (!confirm(
            `Se eliminarán PERMANENTEMENTE ${targets.length} conversaciones.\n` +
            `Se conservan ${keep.size} (recientes, fijadas y actual).\n\n` +
            `¿Continuar?`
        )) {
            return status('Operación cancelada');
        }

        running = true;
        stopped = false;
        render();

        let deleted = 0;
        let skipped = 0;
        let error = '';

        try {
            for (const chat of targets) {
                if (stopped) break;

                status(
                    `Procesando ${deleted + skipped + 1}/${targets.length}\n` +
                    chat.title
                );

                const res = await deleteChat(chat);

                if (res === 'deleted') deleted++;
                else skipped++;

                chats.delete(chat.id);
                remove = remove.filter(c => c.id !== chat.id);
                render();
            }
        } catch (e) {
            console.error('[Limpieza]', e);
            error = '\nProceso detenido: ' + e.message;
        } finally {
            running = false;
            refresh();
            status(
                `${deleted} eliminadas, ${skipped} omitidas por estar fijadas.` +
                error
            );
        }
    }

    $('load').onclick = loadAll;
    $('scan').onclick = () => {
        refresh();
        status('Análisis actualizado. No se ha borrado nada.');
    };
    $('delete').onclick = runDelete;
    $('stop').onclick = () => {
        stopped = true;
        status('Detención solicitada...');
    };
    $('close').onclick = () => { if (!running) host.remove(); };

    refresh();
    status(
        chats.size
            ? 'Listo. No se ha borrado nada. Pulsa "Cargar todo el historial" y revisa las listas.'
            : 'Abre la barra lateral y pulsa "Analizar".'
    );
})();
