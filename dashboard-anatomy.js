// Coordinates use pixels in the original 280 × 625 illustration.
const dashboardAnatomy = (() => {
  const regions = {
    temperature: {
      x: 129, y: 58, metric: 'temp', unit: '°C',
      name: ['Temperature', 'Lämpötila'],
      label: ['Device temperature reading', 'Laitteen lämpötilalukema'],
      detail: ['The body regulates heat through processes such as sweating. The overlay illustrates the wearable reading across the body.',
        'Keho säätelee lämpöä esimerkiksi hikoilemalla. Korostus havainnollistaa laitteen lukemaa koko kehossa.'],
      shape: '<ellipse class="hb-thermal" cx="132" cy="214" rx="70" ry="129"/><ellipse class="hb-thermal" cx="127" cy="55" rx="33" ry="46"/>',
    },
    lungs: {
      x: 101, y: 164, metric: 'spo2', unit: '%',
      name: ['Lungs', 'Keuhkot'],
      label: ['Wearable blood oxygen (SpO₂)', 'Laitteen veren happisaturaatio (SpO₂)'],
      detail: ['The lungs exchange oxygen and carbon dioxide. SpO₂ estimates blood oxygen saturation. The breathing animation is illustrative.',
        'Keuhkot vaihtavat happea ja hiilidioksidia. SpO₂ arvioi veren happisaturaatiota. Hengitysanimaatio on havainnollistava.'],
      shape: '<path d="M119 123C100 115 83 145 77 166C72 186 75 207 83 213C91 215 111 207 121 195C132 179 129 135 119 123Z"/><path d="M150 123C162 119 177 138 182 151C190 173 189 195 181 208C178 211 174 209 171 207C185 186 165 166 155 154C154 141 148 132 150 123Z"/>',
    },
    heart: {
      x: 151, y: 179, metric: 'hr', unit: 'bpm',
      name: ['Heart', 'Sydän'],
      label: ['Wearable heart rate', 'Laitteen mittaama syke'],
      detail: ['The heart pumps blood through the body. The glow follows the latest heart-rate reading.',
        'Sydän pumppaa verta elimistöön. Hehku seuraa viimeisintä sykelukemaa.'],
      shape: '<path d="M135 154C138 151 139 143 144 141C152 137 160 147 155 155C168 157 174 171 174 187C175 201 165 206 151 201C139 196 130 187 127 174C124 165 128 157 135 154Z"/>',
    },
    intestines: {
      x: 129, y: 270,
      name: ['Intestines', 'Suolisto'],
      label: ['Anatomy guide', 'Anatomiaopas'],
      detail: ['The small intestine absorbs nutrients. The large intestine absorbs water. The wearable does not measure digestion.',
        'Ohutsuoli imeyttää ravintoaineita ja paksusuoli vettä. Laite ei mittaa ruoansulatusta.'],
      shape: '<path d="M164 224C174 223 171 239 168 246C173 261 172 281 161 294C155 301 145 301 140 300L134 320C126 326 122 313 124 302C113 298 105 297 99 290C86 282 90 262 93 251C93 239 101 232 109 236C127 243 145 237 157 226Z"/>',
    },
    movement: {
      x: 186, y: 352, metric: 'acc', unit: 'm/s²',
      name: ['Movement', 'Liike'],
      label: ['Wearable acceleration', 'Laitteen mittaama kiihtyvyys'],
      detail: ['Muscles move bones at joints. These markers illustrate motion from the wearable, which measures acceleration at the device.',
        'Lihakset liikuttavat luita nivelissä. Merkit havainnollistavat liikettä laitteen mittaaman kiihtyvyyden avulla.'],
      shape: '<path d="M211 132L238 244L254 316M186 351L178 454L185 552M79 349L79 454L70 553M36 157L29 239L16 323"/><circle cx="211" cy="132" r="13"/><circle cx="238" cy="244" r="12"/><circle cx="254" cy="316" r="11"/><circle cx="186" cy="351" r="15"/><circle cx="178" cy="454" r="14"/><circle cx="79" cy="349" r="11"/><circle cx="79" cy="454" r="11"/>',
    },
  };
  const svgNamespace = 'http://www.w3.org/2000/svg';
  const copy = pair => pair[document.documentElement.lang === 'fi' ? 1 : 0];
  let latest = {};
  let alerts = {};
  let readingSource = '';
  let view;
  let observer;

  function render() {
    const buttons = Object.entries(regions).map(([id, region]) => `
      <button type="button" class="hb-hotspot" data-region="${id}" style="--x:${region.x / 2.8}%;--y:${region.y / 6.25}%"
        aria-label="${copy(region.name)}" aria-controls="hb-anatomy-panel" aria-expanded="false"></button>`).join('');
    const shapes = Object.entries(regions).map(([id, region]) =>
      `<g class="hb-region" data-region="${id}">${region.shape}</g>`).join('');
    return `<div class="hb-anatomy-stage">
      <img class="hb-anatomy hb-anatomy-art" src="./digital-human.webp" alt="Futuristic blue digital human anatomy illustration" decoding="async" style="object-fit:contain;width:100%;max-width:380px;height:auto;max-height:520px;border-radius:16px"/>
      <div class="hb-anatomy-map" role="group" aria-label="${copy(['Explore the anatomy illustration', 'Tutustu anatomiakuvaan'])}">
        <svg viewBox="0 0 280 625" class="hb-anatomy-overlay" aria-hidden="true">
          <defs><radialGradient id="hb-thermal-gradient">
            <stop offset="0" stop-color="#ff9e59" stop-opacity=".42"/><stop offset="1" stop-color="#ff755f" stop-opacity="0"/>
          </radialGradient></defs>
          ${shapes}<g class="hb-anatomy-link"></g>
        </svg>
        ${buttons}
      </div>
      <section id="hb-anatomy-panel" class="hb-anatomy-panel" aria-labelledby="hb-anatomy-name" hidden>
        <button type="button" class="hb-anatomy-close" aria-label="${copy(['Close anatomy details', 'Sulje anatomian tiedot'])}">×</button>
        <h3 id="hb-anatomy-name"></h3>
        <p class="hb-anatomy-reading"></p>
        <p class="hb-anatomy-detail"></p>
      </section>
    </div>`;
  }

  function mount(stage) {
    observer?.disconnect();
    const map = stage.querySelector('.hb-anatomy-map');
    const panel = stage.querySelector('.hb-anatomy-panel');
    const close = panel.querySelector('button');
    view = { stage, map, panel, close, buttons: [...map.querySelectorAll('button')],
      shapes: [...map.querySelectorAll('.hb-region')],
      link: map.querySelector('.hb-anatomy-link'), reading: panel.querySelector('.hb-anatomy-reading'),
      name: panel.querySelector('h3'), detail: panel.querySelector('.hb-anatomy-detail'),
      selected: '', hover: '', focused: '', active: '' };
    observer = new ResizeObserver(drawLink);
    observer.observe(map);
    observer.observe(panel);
    for (const button of view.buttons) {
      const { region } = button.dataset;
      button.addEventListener('pointerenter', event => {
        if (event.pointerType === 'touch') return;
        view.hover = region;
        refresh();
      });
      button.addEventListener('pointerleave', () => {
        if (view.hover === region) view.hover = '';
        refresh();
      });
      button.addEventListener('focus', () => {
        if (button.matches(':focus-visible')) view.focused = region;
        refresh();
      });
      button.addEventListener('blur', () => {
        view.focused = '';
        refresh();
      });
      button.addEventListener('click', () => {
        view.selected = view.selected === region ? '' : region;
        if (!view.selected) view.hover = view.focused = '';
        refresh();
      });
    }
    close.addEventListener('click', dismiss);
    stage.addEventListener('keydown', event => {
      if (event.key === 'Escape' && view.active) dismiss();
    });
    refresh();
  }

  function dismiss() {
    const trigger = view.buttons.find(button => button.dataset.region === view.selected);
    if (trigger && view.panel.contains(document.activeElement)) trigger.focus();
    view.selected = view.hover = view.focused = '';
    refresh();
  }

  function update(reading, source, flags) {
    latest = reading;
    alerts = flags;
    readingSource = source;
    refresh();
  }

  function localize() {
    if (!view) return;
    view.map.setAttribute('aria-label', copy(['Explore the anatomy illustration', 'Tutustu anatomiakuvaan']));
    view.close.setAttribute('aria-label', copy(['Close anatomy details', 'Sulje anatomian tiedot']));
    refresh();
  }

  function refresh() {
    if (!view) return;
    const { stage, buttons, shapes, panel, close, name, detail, reading } = view;
    const active = view.selected || view.hover || view.focused;
    const beat = Number.isFinite(latest.hr) && latest.hr > 0;
    const temperature = Number.isFinite(latest.temp) && latest.temp > 0;
    const motion = Number.isFinite(latest.acc) && latest.acc >= 0;
    stage.toggleAttribute('data-beat', beat);
    stage.toggleAttribute('data-thermal', temperature);
    stage.toggleAttribute('data-motion', motion);
    if (beat) stage.style.setProperty('--hb-beat', `${60 / latest.hr}s`);
    if (temperature) stage.style.setProperty('--hb-heat', Math.min(0.55, Math.max(0.1, 0.1 + (latest.temp - 36) * 0.12)));
    if (motion) stage.style.setProperty('--hb-motion', Math.min(0.65, 0.12 + Math.abs(latest.acc - 9.81) / 32));
    for (const node of [...shapes, ...buttons]) {
      const { region } = node.dataset;
      node.dataset.active = String(region === active);
      node.dataset.preview = String(region === view.hover || region === view.focused);
      node.dataset.alert = alerts[region] || '';
      if (node.tagName === 'BUTTON') {
        const alert = alerts[region] ? copy([' · Sensor alert', ' · Anturihälytys']) : '';
        node.setAttribute('aria-label', copy(regions[region].name) + alert);
        node.setAttribute('aria-expanded', String(region === active));
      }
    }
    panel.hidden = !active;
    close.hidden = !view.selected;
    if (active) {
      const region = regions[active];
      name.textContent = copy(region.name);
      detail.textContent = copy(region.detail);
      const value = latest[region.metric];
      const available = Number.isFinite(value) && (region.metric === 'acc' ? value >= 0 : value > 0);
      let label = copy(region.label);
      if (region.metric) {
        const formatted = new Intl.NumberFormat(document.documentElement.lang, {
          maximumFractionDigits: region.metric === 'hr' || region.metric === 'spo2' ? 0 : 1,
        }).format(available ? value : 0);
        const source = readingSource === 'Smartwatch' ? copy(['Smartwatch', 'Älykello']) : readingSource === 'Wokwi/HW' ? 'MQTT' : copy(['Simulator', 'Simulaattori']);
        label += available ? ` · ${formatted} ${region.unit} · ${source}` : copy([' · No reading', ' · Ei lukemaa']);
        if (alerts[active]) label += copy([' · Sensor alert', ' · Anturihälytys']);
      }
      if (reading.textContent !== label) reading.textContent = label;
    }
    const changed = view.active !== active;
    view.active = active;
    if (changed) view.link.replaceChildren();
    if (active) drawLink();
  }

  function drawLink() {
    if (!view?.active || !view.stage.isConnected) return;
    const map = view.map.getBoundingClientRect();
    if (!map.height) return;
    const targetY = (view.panel.getBoundingClientRect().top - map.top) * 625 / map.height;
    const { x, y } = regions[view.active];
    let path = view.link.firstElementChild;
    if (!path) {
      path = document.createElementNS(svgNamespace, 'path');
      path.setAttribute('pathLength', '1');
      view.link.append(path);
    }
    const bend = x < 140 ? 57 : 223;
    const endY = Math.max(y + 12, targetY);
    path.setAttribute('d', `M${x} ${y}Q${bend} ${y + 20} ${bend} ${(y + endY) / 2}T140 ${endY}`);
  }

  return { render, mount, update, localize };
})();
