/* Charts for projects/nyc-taxi-medallion.html. Every number comes from the pipeline's exported JSON. */
(() => {
  const DATA = '../assets/data/nyc-taxi/';
  const FILES = ['summary', 'trips_by_hour', 'trips_by_day', 'top_pickup_zones', 'tips_by_payment_type'];
  const count = n => n.toLocaleString('en-US');
  const compact = n => n.toLocaleString('en-US', { notation: 'compact' });
  const money = n => '$' + n.toFixed(2);
  const percent = n => (n === null ? 'n/a' : n.toFixed(1) + '%');
  const charts = [];

  const setText = (id, text) => { document.getElementById(id).textContent = text; };
  const cssVar = name => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

  function table(id, headers, rows) {
    const el = document.createElement('table');
    el.className = 'data-table';
    const addRow = (parent, cells, tag) => {
      const tr = parent.insertRow();
      cells.forEach((value, i) => {
        const cell = document.createElement(tag);
        cell.textContent = value;
        if (i > 0) cell.className = 'num';
        tr.appendChild(cell);
      });
    };
    addRow(el.createTHead(), headers, 'th');
    const body = el.createTBody();
    rows.forEach(row => addRow(body, row, 'td'));
    document.getElementById(id).replaceChildren(el);
  }

  // On narrow charts, split a long label over two lines so it isn't cut off.
  function wrapLabel(label, chartWidth) {
    if (chartWidth >= 400 || label.length <= 20) return label;
    const cut = label.indexOf('/') + 1 || label.lastIndexOf(' ', 20) + 1;
    return cut ? [label.slice(0, cut).trim(), label.slice(cut)] : label;
  }

  function draw(id, { type = 'bar', labels, values, format, tick = format, horizontal = false, title }) {
    const accent = cssVar('--accent-text');
    const muted = cssVar('--text-muted');
    const grid = cssVar('--border-color');
    const valueAxis = { beginAtZero: true, grid: { color: grid }, border: { display: false }, ticks: { color: muted, callback: tick, maxTicksLimit: 5 } };
    const labelAxis = { grid: { display: false }, border: { color: grid }, ticks: { color: muted, autoSkip: !horizontal, maxRotation: 0, callback(value) { return horizontal ? wrapLabel(this.getLabelForValue(value), this.chart.width) : this.getLabelForValue(value); } } };
    charts.push(new Chart(document.getElementById(id), {
      type,
      data: { labels, datasets: [{
        data: values, backgroundColor: accent, borderColor: accent, maxBarThickness: 24,
        ...(type === 'bar'
          ? { borderRadius: 4 }
          : { borderWidth: 2, pointRadius: 0, pointHoverRadius: 5, pointHitRadius: 12 })
      }] },
      options: {
        indexAxis: horizontal ? 'y' : 'x',
        maintainAspectRatio: false,
        animation: false,
        interaction: { mode: 'index', axis: horizontal ? 'y' : 'x', intersect: false },
        scales: horizontal ? { x: valueAxis, y: labelAxis } : { x: labelAxis, y: valueAxis },
        plugins: {
          legend: { display: false },
          tooltip: { displayColors: false, callbacks: { title: items => title(items[0].label), label: item => format(item.raw) } }
        }
      }
    }));
  }

  function render(d) {
    charts.splice(0).forEach(chart => chart.destroy());
    const hours = d.trips_by_hour, days = d.trips_by_day, zones = d.top_pickup_zones, tips = d.tips_by_payment_type;
    const same = label => label;
    const trips = n => count(n) + ' trips';
    const hourTitle = label => label + ':00 to ' + label + ':59';

    draw('hourTrips', { labels: hours.map(r => r.hour), values: hours.map(r => r.trips), format: trips, tick: compact, title: hourTitle });
    draw('hourFare', { type: 'line', labels: hours.map(r => r.hour), values: hours.map(r => r.avg_fare), format: money, tick: n => '$' + n, title: hourTitle });
    draw('dayTrips', { labels: days.map(r => r.day), values: days.map(r => r.trips), format: trips, tick: compact, title: label => 'Day ' + label });
    draw('zoneTrips', { labels: zones.map(zoneName), values: zones.map(r => r.trips), format: trips, tick: compact, horizontal: true, title: same });
    draw('tipPct', { labels: tips.map(r => r.payment_label), values: tips.map(r => r.avg_tip_pct), format: percent, tick: n => n + '%', horizontal: true, title: same });
  }

  const zoneName = r => r.pickup_zone || 'Zone ' + r.pickup_zone_id;

  function fill(d) {
    const s = d.summary;
    const [year, month] = s.month.split('-').map(Number);
    setText('month', new Date(year, month - 1).toLocaleDateString('en-US', { month: 'long', year: 'numeric' }));
    setText('bronzeRows', count(s.bronze_rows));
    setText('silverRows', count(s.silver_rows));
    setText('goldRows', count(Object.values(s.gold_rows).reduce((a, b) => a + b, 0)));
    setText('droppedRows', count(s.dropped_rows));
    table('dropTable', ['Reason', 'Rows'], Object.entries(s.drop_reasons).map(([k, v]) => [k, count(v)]));
    table('hourTable', ['Hour', 'Trips', 'Average fare'], d.trips_by_hour.map(r => [r.hour, count(r.trips), money(r.avg_fare)]));
    table('dayTable', ['Day', 'Trips'], d.trips_by_day.map(r => [r.day, count(r.trips)]));
    table('zoneTable', ['Zone', 'Trips'], d.top_pickup_zones.map(r => [zoneName(r), count(r.trips)]));
    table('tipTable', ['Payment type', 'Trips', 'Tip %'], d.tips_by_payment_type.map(r => [r.payment_label, count(r.trips), percent(r.avg_tip_pct)]));
  }

  async function start() {
    const loaded = await Promise.all(FILES.map(async name => {
      const response = await fetch(DATA + name + '.json');
      if (!response.ok) throw new Error(name + ': ' + response.status);
      return [name, await response.json()];
    }));
    const data = Object.fromEntries(loaded);
    fill(data);
    render(data);
    new MutationObserver(() => render(data))
      .observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
  }

  document.addEventListener('DOMContentLoaded', () => start().catch(error => {
    console.error(error);
    document.getElementById('loadError').hidden = false;
  }));
})();
