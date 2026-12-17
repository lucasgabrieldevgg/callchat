/* i18n test — English default, first-open picker, persistence, immediate switch.
   jsdom loads the real index.html and clicks the real controls. */
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
let ok = 0, fail = 0;
const t = (n, c) => { if (c) { ok++; console.log('  ✓ ' + n); } else { fail++; console.log('  ✗ ' + n); } };
const tick = () => new Promise(r => setTimeout(r, 30));

function load(savedLang) {
  return new JSDOM(html, {
    runScripts: 'dangerously', pretendToBeVisual: true,
    url: 'https://lucsdevgg.github.io/callchat/',
    beforeParse(window) {
      if (savedLang) window.localStorage.setItem('callchat-lang', savedLang);
    },
  });
}
const PT_VISIBLE = ['sem login', 'Criar chamada', 'Entrar na chamada', 'Seu nome', 'Copiar convite',
  'Mensagens', 'Transcrição', 'Configurações', 'grátis', 'nada gravado', 'mensagem…'];

(async () => {
  console.log('\n🌐 i18n CallChat\n');

  /* ── first open: picker, English pre-selected ── */
  let dom = load(null); let w = dom.window, d = w.document; await tick();
  t('primeira abertura: picker visível', !d.querySelector('#lang-picker').hidden);
  t('English pré-selecionado (aria-checked)', d.querySelector('#lang-en').getAttribute('aria-checked') === 'true'
    && d.querySelector('#lang-pt').getAttribute('aria-checked') === 'false');
  t('picker acessível: dialog + radiogroup', !!d.querySelector('[role="dialog"][aria-modal="true"]')
    && !!d.querySelector('[role="radiogroup"]'));
  t('nomes English / Português (BR)', d.body.textContent.includes('English')
    && d.body.textContent.includes('Português (BR)'));
  t('default EN: html lang + título + h1', d.documentElement.lang === 'en'
    && /no login/.test(d.title) && /Calls right from your browser/.test(d.querySelector('h1').textContent));
  const clone = d.body.cloneNode(true);
  clone.querySelectorAll('script,style').forEach(el => el.remove());
  const visEn = clone.textContent;
  t('zero string PT visível em EN (exceto nome do idioma)',
    PT_VISIBLE.every(p => !visEn.includes(p)));
  t('EN: placeholder/título/aria acompanham',
    d.querySelector('#chat-in').placeholder === 'message…'
    && d.querySelector('#c-mic').title === 'microphone on/off'
    && /Language: English/.test(d.querySelector('#b-lang').getAttribute('aria-label')));

  /* ── preview pt-BR, then Continue persists ── */
  d.querySelector('#lang-pt').click(); await tick();
  t('clicar Português (BR) pré-visualiza na hora', d.documentElement.lang === 'pt-BR'
    && /Chamada direto do navegador/.test(d.querySelector('h1').textContent)
    && /sem login/.test(d.title));
  t('pré-visualização ainda não salva', w.localStorage.getItem('callchat-lang') === null);
  d.querySelector('#lang-continue').click(); await tick();
  t('Continuar salva pt-BR e fecha o picker',
    w.localStorage.getItem('callchat-lang') === 'pt-BR' && d.querySelector('#lang-picker').hidden);
  t('PT completo: botões/chat/cfg', d.querySelector('#b-criar').textContent.includes('Criar chamada')
    && d.querySelector('#tab-msg').textContent.includes('Mensagens')
    && d.querySelector('#cfg-tr').textContent.includes('LIGADA')
    && d.querySelector('#c-sair').title === 'sair da chamada');

  /* ── reload with saved pt-BR: no picker ── */
  dom = load('pt-BR'); w = dom.window; d = w.document; await tick();
  t('reabrir com pt-BR salvo: sem picker, já em PT',
    d.querySelector('#lang-picker').hidden && d.documentElement.lang === 'pt-BR'
    && /sem login/.test(d.title));
  t('botão do header mostra PT + aria PT', d.querySelector('#b-lang').textContent.includes('PT')
    && /Português \(BR\)/.test(d.querySelector('#b-lang').getAttribute('aria-label')));

  /* ── header button: immediate switch both ways ── */
  d.querySelector('#b-lang').click(); await tick();
  t('botão header troca pra EN na hora e persiste',
    d.documentElement.lang === 'en' && w.localStorage.getItem('callchat-lang') === 'en'
    && d.querySelector('#b-criar').textContent.includes('Create call'));
  d.querySelector('#b-lang').click(); await tick();
  t('botão header volta pra PT na hora', d.documentElement.lang === 'pt-BR'
    && w.localStorage.getItem('callchat-lang') === 'pt-BR');

  /* ── close = English (X and Esc), even after previewing PT ── */
  dom = load(null); w = dom.window; d = w.document; await tick();
  d.querySelector('#lang-pt').click(); await tick();
  d.querySelector('#lang-close').click(); await tick();
  t('fechar no X = English (salvo)', w.localStorage.getItem('callchat-lang') === 'en'
    && d.documentElement.lang === 'en' && d.querySelector('#lang-picker').hidden);

  dom = load(null); w = dom.window; d = w.document; await tick();
  d.querySelector('#lang-picker').dispatchEvent(
    new w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); await tick();
  t('Esc = English (salvo)', w.localStorage.getItem('callchat-lang') === 'en'
    && d.querySelector('#lang-picker').hidden);

  /* ── keyboard: arrows move the selection ── */
  dom = load(null); w = dom.window; d = w.document; await tick();
  d.querySelector('#lang-picker').dispatchEvent(
    new w.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })); await tick();
  t('seta do teclado seleciona Português (BR)',
    d.querySelector('#lang-pt').getAttribute('aria-checked') === 'true');
  d.querySelector('#lang-picker').dispatchEvent(
    new w.KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true })); await tick();
  t('seta de volta seleciona English',
    d.querySelector('#lang-en').getAttribute('aria-checked') === 'true');

  /* ── saved en: no picker ── */
  dom = load('en'); w = dom.window; d = w.document; await tick();
  t('reabrir com en salvo: sem picker', d.querySelector('#lang-picker').hidden
    && d.documentElement.lang === 'en');

  console.log('\n══════════════════════════');
  console.log(`RESULTADO i18n: ${ok} ✓ / ${fail} ✗`);
  process.exit(fail === 0 ? 0 : 1);
})().catch(e => { console.error('i18n test erro fatal:', e); process.exit(1); });
