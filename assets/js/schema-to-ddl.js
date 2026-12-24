/**
 * Schema-to-DDL Studio
 * Shiva Cheruvu
 *
 * Turns a CSV sample into BigQuery DDL, Delta Lake DDL, a PySpark schema and
 * Lakeflow expectations. Everything runs in the browser. The only request this
 * file makes is for the bundled sample CSV, when "Load sample" is clicked.
 *
 * The first half is pure functions (exposed as window.SchemaToDdl for
 * tests/schema-to-ddl.test.html). The second half wires up the page.
 */
(function () {
  'use strict';

  const MAX_BYTES = 5 * 1024 * 1024;
  const MAX_ROWS = 1000;
  const INT64_MIN = -(2n ** 63n);
  const INT64_MAX = 2n ** 63n - 1n;

  /* -------------------------------------------------------------
   * 1. CSV parsing (RFC 4180: quoted commas, quotes and newlines)
   * ------------------------------------------------------------- */
  function parseCsv(text, maxRows = MAX_ROWS) {
    const records = [];
    let row = [];
    let field = '';
    let quoted = false;     // currently inside quotes
    let wasQuoted = false;  // this field started with a quote
    let i = text.charCodeAt(0) === 0xfeff ? 1 : 0;

    const endField = () => { row.push(field); field = ''; wasQuoted = false; };
    const endRow = () => {
      const blankLine = row.length === 0 && field === '' && !wasQuoted;
      if (!blankLine) { endField(); records.push(row); }
      row = [];
    };

    // Header + maxRows data rows, then stop reading.
    for (; i < text.length && records.length <= maxRows; i++) {
      const c = text[i];
      if (quoted) {
        if (c !== '"') field += c;
        else if (text[i + 1] === '"') { field += '"'; i++; }
        else quoted = false;
      } else if (c === '"' && field.trim() === '' && !wasQuoted) {
        field = '';
        quoted = true;
        wasQuoted = true;
      } else if (c === ',') {
        endField();
      } else if (c === '\n' || c === '\r') {
        if (c === '\r' && text[i + 1] === '\n') i++;
        endRow();
      } else {
        field += c;
      }
    }
    const truncated = records.length > maxRows && text.slice(i).trim() !== '';
    const unclosedQuote = quoted;
    if (records.length <= maxRows) endRow();

    const header = records.shift() || [];
    return {
      header,
      rows: records,
      truncated,
      unclosedQuote,
      unevenRows: records.filter((r) => r.length !== header.length).length,
      end: i,
    };
  }

  /* -------------------------------------------------------------
   * 2. Column names
   * ------------------------------------------------------------- */
  function toSnakeCase(name) {
    const s = String(name)
      .normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
      .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
      .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '_')
      .slice(0, 200)
      .replace(/^_+|_+$/g, '');
    return /^[0-9]/.test(s) ? `col_${s}` : s;
  }

  /** Cleans every header, names blank ones by position and makes duplicates unique. */
  function cleanNames(headers) {
    const used = new Set();
    return headers.map((h, i) => {
      const base = toSnakeCase(h) || `column_${i + 1}`;
      let name = base;
      for (let n = 2; used.has(name); n++) name = `${base}_${n}`;
      used.add(name);
      return name;
    });
  }

  /* -------------------------------------------------------------
   * 3. Type inference
   * ------------------------------------------------------------- */
  // Only true/false: those are the words Spark's CSV reader accepts for BOOLEAN.
  const isBool = (v) => /^(true|false)$/i.test(v);

  // A leading zero (zip codes, padded IDs) means text: a number type would drop the zero.
  const hasLeadingZero = (v) => /^[+-]?0\d/.test(v);
  const isInteger = (v) => /^[+-]?\d+$/.test(v) && !hasLeadingZero(v);
  const isInt64 = (v) => {
    if (!isInteger(v)) return false;
    if (v.length < 19) return true;
    const n = BigInt(v.replace('+', ''));
    return n >= INT64_MIN && n <= INT64_MAX;
  };
  const isPlainDecimal = (v) => /^[+-]?(\d+\.?\d*|\.\d+)$/.test(v) && !hasLeadingZero(v);
  const isDouble = (v) =>
    /^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i.test(v) && !hasLeadingZero(v) && Number.isFinite(Number(v));

  function decimalShape(v) {
    const [whole, frac = ''] = v.replace(/^[+-]/, '').split('.');
    return { whole: whole.length, scale: frac.length };
  }

  function isDate(v) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v);
    if (!m) return false;
    const [y, mo, d] = m.slice(1).map(Number);
    if (y < 1 || mo < 1 || mo > 12) return false;
    const leap = (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
    const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][mo - 1];
    return d >= 1 && d <= days;
  }

  // Up to 6 fractional digits: BigQuery and Delta timestamps hold microseconds.
  const TIMESTAMP_RE =
    /^(\d{4}-\d{2}-\d{2})[T ]([01]\d|2[0-3]):([0-5]\d)(?::([0-5]\d)(?:\.(\d{1,6}))?)?(Z|[+-](?:0\d|1[0-4]):?[0-5]\d)?$/;
  const isTimestamp = (v) => {
    const m = TIMESTAMP_RE.exec(v);
    return m !== null && isDate(m[1]);
  };

  /** Sortable [ms, micros] for a value that passed isTimestamp or isDate. No zone = UTC. */
  function timestampKey(v) {
    if (isDate(v)) return [Date.parse(`${v}T00:00:00Z`), 0];
    const [, date, h, mi, s = '00', frac = '', zone = 'Z'] = TIMESTAMP_RE.exec(v);
    const tz = zone.length === 5 ? `${zone.slice(0, 3)}:${zone.slice(3)}` : zone;
    return [Date.parse(`${date}T${h}:${mi}:${s}${tz}`), Number(frac.padEnd(6, '0'))];
  }

  /**
   * values: non-null strings. Order: BOOL, INT, DECIMAL, DOUBLE, DATE, TIMESTAMP, STRING.
   * Returns { kind, precision?, scale? }.
   */
  function inferType(values) {
    if (values.length === 0) return { kind: 'STRING' };
    const all = (test) => values.every(test);

    if (all(isBool)) return { kind: 'BOOL' };
    if (all(isInt64)) return { kind: 'INT' };
    if (all(isPlainDecimal)) {
      const shapes = values.map(decimalShape);
      const whole = Math.max(...shapes.map((x) => x.whole));
      const scale = Math.max(...shapes.map((x) => x.scale));
      // BigQuery NUMERIC holds 29 digits before the point.
      if (scale <= 4 && whole <= 29) {
        // At least 18 digits, so later rows can be bigger than the sample.
        return { kind: 'DECIMAL', precision: Math.max(18, whole + scale), scale };
      }
      // Whole numbers too long for NUMERIC are IDs; DOUBLE would round them.
      if (all(isInteger)) return { kind: 'STRING' };
    }
    if (all(isDouble)) return { kind: 'DOUBLE' };
    if (all(isDate)) return { kind: 'DATE' };
    if (all((v) => isTimestamp(v) || isDate(v))) return { kind: 'TIMESTAMP' };
    return { kind: 'STRING' };
  }

  /* -------------------------------------------------------------
   * 4. Column profile
   * ------------------------------------------------------------- */
  const compareNative = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

  function comparator(type) {
    switch (type.kind) {
      case 'INT':
        return (a, b) => compareNative(BigInt(a.replace('+', '')), BigInt(b.replace('+', '')));
      case 'DECIMAL': {
        const scaled = (v) => {
          const [w, f = ''] = v.replace('+', '').split('.');
          return BigInt(w.replace('-', '') + f.padEnd(type.scale, '0')) * (v.startsWith('-') ? -1n : 1n);
        };
        return (a, b) => compareNative(scaled(a), scaled(b));
      }
      case 'DOUBLE':
        return (a, b) => Number(a) - Number(b);
      case 'BOOL':
        return (a, b) => compareNative(a.toLowerCase(), b.toLowerCase());
      case 'TIMESTAMP':
        return (a, b) => {
          const [x, y] = [timestampKey(a), timestampKey(b)];
          return x[0] - y[0] || x[1] - y[1];
        };
      default:
        return compareNative;
    }
  }

  function profileColumns(parsed) {
    const names = cleanNames(parsed.header);
    const total = parsed.rows.length;
    return names.map((name, i) => {
      const values = [];
      for (const row of parsed.rows) {
        const v = (row[i] ?? '').trim();
        if (v !== '') values.push(v);
      }
      const type = inferType(values);
      const compare = comparator(type);
      let min = null;
      let max = null;
      for (const v of values) {
        if (min === null || compare(v, min) < 0) min = v;
        if (max === null || compare(v, max) > 0) max = v;
      }
      const nulls = total - values.length;
      return {
        original: parsed.header[i],
        name,
        type,
        total,
        nulls,
        nullPct: total ? (nulls / total) * 100 : null,
        distinct: new Set(values).size,
        min,
        max,
        sample: values.length ? values[0] : null,
        values,
      };
    });
  }

  /* -------------------------------------------------------------
   * 5. Table names
   * ------------------------------------------------------------- */
  /** "sales.orders" -> ['sales', 'orders']. At most catalog.schema.table. */
  function tableParts(input) {
    const parts = String(input || '')
      .split('.')
      .map((p) => p.trim().replace(/[^A-Za-z0-9_-]+/g, '_'))
      .filter((p) => /[A-Za-z0-9]/.test(p))
      .slice(-3);
    return parts.length ? parts : ['my_table'];
  }
  const tick = (s) => `\`${s}\``;

  /* -------------------------------------------------------------
   * 6. Generators
   * ------------------------------------------------------------- */
  const BIGQUERY = {
    STRING: 'STRING', INT: 'INT64', DOUBLE: 'FLOAT64', DECIMAL: 'NUMERIC',
    BOOL: 'BOOL', DATE: 'DATE', TIMESTAMP: 'TIMESTAMP',
  };
  const DELTA = {
    STRING: 'STRING', INT: 'BIGINT', DOUBLE: 'DOUBLE', DECIMAL: 'DECIMAL',
    BOOL: 'BOOLEAN', DATE: 'DATE', TIMESTAMP: 'TIMESTAMP',
  };
  const SPARK = {
    STRING: 'StringType', INT: 'LongType', DOUBLE: 'DoubleType', DECIMAL: 'DecimalType',
    BOOL: 'BooleanType', DATE: 'DateType', TIMESTAMP: 'TimestampType',
  };
  const NUMERIC_KINDS = ['INT', 'DECIMAL', 'DOUBLE'];

  const bigQueryType = (t) => BIGQUERY[t.kind];
  const args = (t) => (t.kind === 'DECIMAL' ? `(${t.precision}, ${t.scale})` : '');
  const deltaType = (t) => DELTA[t.kind] + args(t).replace(' ', '');
  const sqlString = (s) =>
    `'${s.replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/\s+/g, ' ')}'`;

  function toBigQuery(columns, table) {
    const parts = tableParts(table);
    // BigQuery tables always live in a dataset.
    if (parts.length === 1) parts.unshift('my_dataset');
    const width = Math.max(...columns.map((c) => c.name.length)) + 2;
    const lines = columns.map((c) => `  ${tick(c.name).padEnd(width)} ${bigQueryType(c.type)}`);
    return `CREATE TABLE ${tick(parts.join('.'))} (\n${lines.join(',\n')}\n);`;
  }

  function columnComment(c) {
    const header = c.original.trim();
    return header ? `CSV column: ${header}` : 'CSV column with a blank header';
  }

  function toDelta(columns, table) {
    const nameWidth = Math.max(...columns.map((c) => c.name.length)) + 2;
    const typeWidth = Math.max(...columns.map((c) => deltaType(c.type).length));
    const lines = columns.map((c) =>
      `  ${tick(c.name).padEnd(nameWidth)} ${deltaType(c.type).padEnd(typeWidth)} COMMENT ${sqlString(columnComment(c))}`);
    return `CREATE TABLE ${tableParts(table).map(tick).join('.')} (\n${lines.join(',\n')}\n)\nUSING DELTA;`;
  }

  function toPySpark(columns) {
    const types = [...new Set(columns.map((c) => SPARK[c.type.kind]))].sort();
    const imports = ['StructType', 'StructField', ...types].map((t) => `    ${t},`).join('\n');
    const fields = columns.map((c) =>
      `    StructField("${c.name}", ${SPARK[c.type.kind]}${args(c.type) || '()'}, True),`);
    return `from pyspark.sql.types import (\n${imports}\n)\n\nschema = StructType([\n${fields.join('\n')}\n])`;
  }

  /* Regex checks. No backslashes in the patterns, so they need no escaping
     as they pass through Python and Spark SQL strings. */
  const EMAIL = '^[^@ ]+@[^@ ]+[.][^@ ]+$';
  const UUID = '^[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$';

  /** The regex a column should match, or null if it doesn't look like an email or ID. */
  function formatPattern(c) {
    if (!c.values.length || !['STRING', 'INT'].includes(c.type.kind)) return null;
    const every = (re) => { const r = new RegExp(re); return c.values.every((v) => r.test(v)); };

    const emailShare = c.values.filter((v) => new RegExp(EMAIL).test(v)).length / c.values.length;
    if (emailShare === 1 || (/(^|_)e?mail(_|$)/.test(c.name) && emailShare >= 0.5)) return EMAIL;
    if (every(UUID)) return UUID;
    if (!/(^|_)(id|uuid|guid)$/.test(c.name)) return null;

    if (every('^[0-9]+$')) return '^[0-9]+$';
    const prefix = /^([A-Za-z]+[-_]?)[0-9]+$/.exec(c.values[0]);
    if (prefix && every(`^${prefix[1]}[0-9]+$`)) return `^${prefix[1]}[0-9]+$`;
    return every('^[A-Za-z0-9_-]+$') ? '^[A-Za-z0-9_-]+$' : null;
  }

  function expectations(columns) {
    const notNull = [];
    const ranges = [];
    const formats = [];
    for (const c of columns) {
      const col = tick(c.name);
      // A null isn't a bad value in a column that already has some.
      const orNull = c.nulls > 0 ? `${col} IS NULL OR ` : '';
      const pattern = formatPattern(c);
      if (c.total > 0 && c.nulls === 0) {
        notNull.push(`@dlt.expect_or_drop("${c.name}_not_null", "${col} IS NOT NULL")`);
      }
      if (pattern) {
        const value = c.type.kind === 'STRING' ? col : `CAST(${col} AS STRING)`;
        formats.push(`@dlt.expect("${c.name}_format", "${orNull}${value} RLIKE '${pattern}'")`);
      } else if (NUMERIC_KINDS.includes(c.type.kind)) {
        // Numeric IDs get the format check only: a range would flag every new ID.
        const n = (v) => v.replace('+', '');
        ranges.push(`@dlt.expect("${c.name}_in_range", "${orNull}${col} BETWEEN ${n(c.min)} AND ${n(c.max)}")`);
      }
    }
    return { notNull, ranges, formats };
  }

  function toLakeflow(columns, table) {
    const parts = tableParts(table);
    const base = toSnakeCase(parts[parts.length - 1]) || 'my_table';
    const source = parts.map((p) => (/^[A-Za-z_]\w*$/.test(p) ? p : tick(p))).join('.');
    const { notNull, ranges, formats } = expectations(columns);
    const group = (title, lines) => (lines.length ? [`# ${title}`, ...lines] : []);
    return [
      'import dlt',
      '',
      '',
      '@dlt.table(',
      `    name="${base}_clean",`,
      `    comment="${base} with data quality checks",`,
      ')',
      ...group('No nulls in the sample: drop rows that have one', notNull),
      ...group('Lowest and highest values in the sample: widen these before production', ranges),
      ...group('Text format: count rows that don\'t match, but keep them', formats),
      `def ${base}_clean():`,
      `    return spark.readStream.table("${source}")`,
    ].join('\n');
  }

  function analyze(text, table) {
    const parsed = parseCsv(text);
    const columns = parsed.header.length ? profileColumns(parsed) : [];
    const outputs = columns.length ? {
      bigquery: toBigQuery(columns, table),
      delta: toDelta(columns, table),
      pyspark: toPySpark(columns),
      lakeflow: toLakeflow(columns, table),
    } : null;
    return { parsed, columns, outputs };
  }

  window.SchemaToDdl = {
    MAX_BYTES, MAX_ROWS, parseCsv, toSnakeCase, cleanNames, inferType, profileColumns,
    tableParts, bigQueryType, deltaType, toBigQuery, toDelta, toPySpark, toLakeflow, analyze,
  };

  /* -------------------------------------------------------------
   * 7. Page
   * ------------------------------------------------------------- */
  function initPage() {
    const $ = (id) => document.getElementById(id);
    const input = $('csvInput');
    if (!input) return;

    const tableInput = $('tableName');
    const fileInput = $('fileInput');
    const dropZone = $('dropZone');
    const status = $('status');
    const results = $('results');
    const tabs = [...document.querySelectorAll('[role="tab"]')];
    const count = (n, word) => `${n.toLocaleString('en-US')} ${word}${n === 1 ? '' : 's'}`;

    function setStatus(message, isError = false) {
      status.textContent = message;
      status.classList.toggle('is-error', isError);
    }

    function fail(message) {
      results.hidden = true;
      setStatus(message, true);
    }

    function cell(row, text, className) {
      const td = row.insertCell();
      td.textContent = text ?? '\u2013';
      if (className) td.className = className;
      if (text && text.length > 24) td.title = text;
      return td;
    }

    function renderProfile(columns) {
      const body = $('profileBody');
      body.replaceChildren();
      for (const c of columns) {
        const row = body.insertRow();
        const th = document.createElement('th');
        th.scope = 'row';
        const name = document.createElement('code');
        name.textContent = c.name;
        const original = document.createElement('span');
        original.className = 'original-name';
        const header = c.original.trim();
        original.textContent = !header ? 'blank header' : header === c.name ? 'unchanged' : `was "${header}"`;
        th.append(name, original);
        row.append(th);
        cell(row, deltaType(c.type) === bigQueryType(c.type)
          ? bigQueryType(c.type) : `${bigQueryType(c.type)} / ${deltaType(c.type)}`, 'type');
        // Never round a column with a few nulls down to "0%".
        const pct = c.nullPct;
        cell(row, pct === null ? null : pct > 0 && pct < 0.1 ? '<0.1%' : `${Number(pct.toFixed(1))}%`, 'num');
        cell(row, c.distinct.toLocaleString('en-US'), 'num');
        cell(row, c.min, 'value');
        cell(row, c.max, 'value');
        cell(row, c.sample, 'value');
      }
    }

    function render() {
      const text = input.value;
      if (!text.trim()) {
        results.hidden = true;
        setStatus('');
        return;
      }
      if (text.length > MAX_BYTES || new Blob([text]).size > MAX_BYTES) {
        fail('That CSV is over 5 MB. Paste a smaller sample; only the first 1,000 rows are used.');
        return;
      }
      const { parsed, columns, outputs } = analyze(text, tableInput.value);
      if (!outputs) {
        fail('No columns found. The first line should hold the column names.');
        return;
      }
      renderProfile(columns);
      for (const [key, code] of Object.entries(outputs)) $(`code-${key}`).textContent = code;
      results.hidden = false;

      const notes = [`Read ${count(parsed.rows.length, 'row')} and ${count(columns.length, 'column')}.`];
      if (parsed.truncated) notes.push('Only the first 1,000 rows were used.');
      if (!parsed.rows.length) notes.push('There are no data rows, so every column is STRING.');
      if (parsed.unevenRows) {
        notes.push(`${count(parsed.unevenRows, 'row')} had more or fewer values than the header. Missing values count as null and extra ones are ignored.`);
      }
      if (parsed.unclosedQuote) notes.push('A quote is never closed, so the last row may be wrong.');
      setStatus(notes.join(' '), parsed.unclosedQuote);
    }

    function load(text, tableName) {
      tableInput.value = tableName;
      // Keep the text box light: hold only the rows that get read.
      const { truncated, end } = parseCsv(text);
      input.value = truncated ? text.slice(0, end) : text;
      render();
      if (truncated && !results.hidden) {
        setStatus(`${status.textContent} The file has more rows; only the first 1,000 were used.`);
      }
    }

    async function loadFile(file) {
      if (!/\.csv$/i.test(file.name)) {
        setStatus(`${file.name} isn't a .csv file.`, true);
        return;
      }
      if (file.size > MAX_BYTES) {
        setStatus(`${file.name} is over the 5 MB limit. Try a smaller sample.`, true);
        return;
      }
      try {
        load(await file.text(), toSnakeCase(file.name.replace(/\.csv$/i, '')) || 'my_table');
      } catch {
        setStatus(`${file.name} couldn't be read. Try choosing it again.`, true);
      }
    }

    let timer;
    const renderSoon = () => { clearTimeout(timer); timer = setTimeout(render, 200); };
    input.addEventListener('input', renderSoon);
    tableInput.addEventListener('input', renderSoon);

    $('sampleBtn').addEventListener('click', async () => {
      try {
        const res = await fetch('../assets/data/sample_orders.csv');
        if (!res.ok) throw new Error(res.status);
        load(await res.text(), 'sample_orders');
      } catch {
        setStatus('The sample couldn\'t be loaded. Try again, or paste your own CSV.', true);
      }
    });
    $('clearBtn').addEventListener('click', () => {
      input.value = '';
      tableInput.value = 'my_table';
      render();
      input.focus();
    });

    $('fileBtn').addEventListener('click', () => fileInput.click());
    fileInput.addEventListener('change', () => {
      if (fileInput.files.length) loadFile(fileInput.files[0]);
      fileInput.value = '';
    });

    // Take file drops anywhere on the page, so a near miss doesn't navigate away.
    const hasFile = (e) => [...(e.dataTransfer?.types || [])].includes('Files');
    window.addEventListener('dragover', (e) => {
      if (!hasFile(e)) return;
      e.preventDefault();
      dropZone.classList.add('is-dragging');
    });
    window.addEventListener('dragleave', (e) => {
      if (!e.relatedTarget) dropZone.classList.remove('is-dragging');
    });
    window.addEventListener('drop', (e) => {
      if (!hasFile(e)) return;
      e.preventDefault();
      dropZone.classList.remove('is-dragging');
      if (e.dataTransfer.files.length) loadFile(e.dataTransfer.files[0]);
    });

    function selectTab(tab) {
      for (const t of tabs) {
        const on = t === tab;
        t.setAttribute('aria-selected', String(on));
        t.tabIndex = on ? 0 : -1;
        $(t.getAttribute('aria-controls')).hidden = !on;
      }
    }
    tabs.forEach((tab, i) => {
      tab.addEventListener('click', () => selectTab(tab));
      tab.addEventListener('keydown', (e) => {
        const next = {
          ArrowRight: (i + 1) % tabs.length,
          ArrowLeft: (i - 1 + tabs.length) % tabs.length,
          Home: 0,
          End: tabs.length - 1,
        }[e.key];
        if (next === undefined) return;
        e.preventDefault();
        selectTab(tabs[next]);
        tabs[next].focus();
      });
    });

    async function copyText(text) {
      try {
        await navigator.clipboard.writeText(text);
        return true;
      } catch {
        // Older browsers and pages without clipboard permission.
        const area = document.createElement('textarea');
        area.value = text;
        area.style.cssText = 'position:fixed;opacity:0';
        document.body.append(area);
        area.select();
        const ok = document.execCommand('copy');
        area.remove();
        return ok;
      }
    }
    document.querySelectorAll('[data-copy]').forEach((btn) => {
      let reset;
      btn.addEventListener('click', async () => {
        const ok = await copyText($(btn.dataset.copy).textContent);
        btn.focus();
        btn.textContent = ok ? 'Copied' : 'Select and copy';
        clearTimeout(reset);
        reset = setTimeout(() => { btn.textContent = 'Copy'; }, 2000);
      });
    });

    // The other pages use Bootstrap's script from a CDN for this menu.
    const menuBtn = $('menuBtn');
    menuBtn.addEventListener('click', () => {
      const open = $('navbarSupportedContent').classList.toggle('show');
      menuBtn.setAttribute('aria-expanded', String(open));
    });

    render(); // The browser may have restored text after a reload.
  }

  document.addEventListener('DOMContentLoaded', initPage);
})();
