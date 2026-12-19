export function createCredentials(api) {
  const get = name => document.getElementById('vault-' + name);
  const dialog = get('dialog'), form = dialog.querySelector('form');
  const lines = form.querySelector('textarea');
  const [email, password, secret] = form.querySelectorAll('input');
  const error = form.querySelector('[role=alert]');
  const submit = form.querySelector('[type=submit]');
  const request = body => api('/api/credentials', body, AbortSignal.timeout(10000));
  let data, timer, generation = 0, draft, saving = false, retryAt = 0;
  function status(message, failed = false) {
    get('status').textContent = message;
    get('status').dataset.error = String(failed);
  }
  function element(tag, text) {
    const el = document.createElement(tag);
    el.textContent = text;
    return el;
  }
  function button(label, handler) {
    const el = element('button', label);
    el.onclick = async () => {
      el.disabled = true;
      try { await handler(el); }
      catch (err) { status(err.message, true); }
      finally { el.disabled = false; }
    };
    return el;
  }
  function copy(label, value) {
    const el = button('复制', async () => {
      const result = value();
      if (typeof result === 'string') await navigator.clipboard.writeText(result);
      else if (window.ClipboardItem && navigator.clipboard.write) {
        await navigator.clipboard.write([new ClipboardItem({
          'text/plain': result.then(text => new Blob([text], { type: 'text/plain' }))
        })]);
      } else await navigator.clipboard.writeText(await result);
      status(label + '已复制');
    });
    el.setAttribute('aria-label', '复制' + label);
    return el;
  }
  let revealVersion=0, hideTimer;
  function maskAll(){
    revealVersion++;
    clearTimeout(hideTimer);
    for(const el of get('rows').querySelectorAll('[data-mask]')){
      el.textContent=el.dataset.mask;el.nextElementSibling.textContent='显示';
      el.nextElementSibling.setAttribute('aria-pressed','false');
      el.nextElementSibling.setAttribute('aria-label','显示'+el.nextElementSibling.dataset.subject);
    }
  }
  get('hide').onclick=maskAll;
  function render() {
    maskAll();
    const body = get('rows');
    body.replaceChildren();
    get('count').textContent='';
    if (!data) return;
    const query = get('search').value.trim().toLowerCase();
    const { revision, expires } = data;
    for (const row of data.rows) {
      if (!row.email.toLowerCase().includes(query)) continue;
      const id = row.id;
      const readPassword = async () => (await request({ action:'password', revision, id })).password;
      const tr = body.insertRow();
      tr.insertCell().append(element('span',row.email), copy('邮箱', () => row.email));
      function protectedCell(label,mask,read) {
        const code=element('code',mask);code.dataset.mask=mask;
        const toggle=button('显示',async el=>{
          const showing=el.getAttribute('aria-pressed')==='true';
          maskAll();if(showing)return;
          const version=revealVersion;
          const value=await read();
          if(version!==revealVersion||!timer||document.hidden||!el.isConnected||Date.now()>=expires)return;
          code.textContent=value;el.textContent='隐藏';el.setAttribute('aria-pressed','true');
          el.setAttribute('aria-label','隐藏'+el.dataset.subject);
          hideTimer=setTimeout(maskAll,Math.min(10000,expires-Date.now()));
        });
        toggle.dataset.subject=label+'：'+row.email;
        toggle.setAttribute('aria-label','显示'+toggle.dataset.subject);
        toggle.setAttribute('aria-pressed','false');
        const cell=tr.insertCell();cell.dataset.label=label;
        const copier=copy(label,read);copier.setAttribute('aria-label','复制'+label+'：'+row.email);
        cell.append(code,toggle,copier);
      }
      protectedCell('密码','••••••••',readPassword);
      protectedCell('验证码','••• •••',()=>{
        if(Date.now()>=expires)throw new Error('验证码正在更新，请重新复制。');
        return row.code;
      });
      tr.insertCell().append(button('编辑', () => open(row)), button('删除', async () => {
        if (confirm('从密码与 2FA 删除 ' + row.email + '？删除后无法撤销。')) {
          await save({ action:'delete', revision, id });
        }
      }));
    }
    get('count').textContent=`共 ${body.rows.length} 条凭据`;
    if (!body.rows.length) {
      const cell = body.insertRow().insertCell();
      cell.colSpan = 4;
      cell.textContent = data.rows.length ? '没有匹配的邮箱' : '暂无账号，点击「批量导入」添加。';
    }
  }
  function tick() {
    if (!timer) return;
    const seconds = data ? Math.ceil((data.expires - Date.now()) / 1000) : 0;
    get('progress').hidden=!data?.rows.length;
    get('progress').value=Math.max(0,seconds);
    get('clock').textContent = seconds > 0 && data.rows.length ? `验证码 ${seconds} 秒后更新` : '';
    if (seconds <= 0 && Date.now() >= retryAt && !saving) {
      data = undefined;
      render();
      void refresh();
    }
  }
  async function refresh() {
    if(!timer||saving)return;
    maskAll();
    const current = ++generation;
    retryAt = Infinity;
    status('正在读取…');
    try {
      const result = await request({ action:'list' });
      if (current !== generation) return;
      data = result;
      retryAt = 0;
      status('');
      render();
      tick();
    } catch (err) {
      if (current !== generation) return;
      data = undefined;
      render();
      retryAt = Date.now() + 5000;
      status(err.message + ' 稍后自动重试。', true);
    }
  }
  async function save(input) {
    if (saving) throw new Error('正在保存，请稍后重试。');
    saving = true;
    submit.disabled = true;
    const current = ++generation;
    try {
      const result = await request(input);
      if (current !== generation) return;
      data = result;
      if (dialog.open) dialog.close();
      if (input.action === 'import') get('search').value = '';
      render();
      status(input.action === 'delete' ? '已删除' : '已保存');
    } finally {
      saving = false;
      submit.disabled = false;
      retryAt = 0;
      tick();
    }
  }
  function open(row) {
    if (!timer || !data || saving) return;
    maskAll();
    form.reset();
    error.textContent = '';
    draft = { revision:data.revision, action:row ? 'edit' : 'import', id:row?.id };
    get('title').textContent = row ? '编辑账号' : '批量导入';
    get('batch').hidden = Boolean(row);
    get('fields').hidden = !row;
    email.value = row?.email || '';
    dialog.showModal();
    (row ? email : lines).focus();
  }
  form.onsubmit = async event => {
    event.preventDefault();
    error.textContent = '';
    try {
      await save(draft.action === 'import' ? { ...draft, lines:lines.value }
        : { ...draft, email:email.value, password:password.value, secret:secret.value });
    } catch (err) { error.textContent = err.message; }
  };
  form.querySelector('[type=button]').onclick = () => { if (!saving) dialog.close(); };
  dialog.oncancel = event => { if (saving) event.preventDefault(); };
  dialog.onclose = () => form.reset();
  get('import').onclick = () => open();
  get('refresh').onclick = () => { if (!saving) void refresh(); };
  get('search').oninput = render;
  window.addEventListener('pagehide',maskAll);
  document.addEventListener('visibilitychange', () => {
    if (!timer) return;
    if (document.hidden) render();
    else if (!saving) void refresh();
  });
  return {
    display(active) {
      document.getElementById('credentials-page').hidden = !active;
      if (Boolean(timer) === active) return;
      if (active) {
        timer = setInterval(tick, 250);
        void refresh();
      } else {
        generation++;
        clearInterval(timer);
        timer = undefined;
        data = undefined;
        if (dialog.open) dialog.close();
        render();
      }
    }
  };
}
