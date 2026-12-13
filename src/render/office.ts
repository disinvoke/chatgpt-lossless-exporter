// Office and database formats without extra dependencies.
//   XLSX: SpreadsheetML package (ZIP of XML parts) built with the archive's own ZIP writer.
//   DOCX: WordprocessingML package generated from the conversation's Markdown.
//   SQL:  a plain SQLite script (`sqlite3 archive.db < archive.sql`).
// Rows are accumulated as XML / SQL fragments while an export runs, so whole-account exports never
// need every row in memory as objects.
import { Marked, type Token, type Tokens } from 'marked';
import { ZipWriter } from '../archive/zip.ts';
import { safeHref } from './mdhtml.ts';

// ---------------------------------------------------------------------------------------------
// XML helpers

// Characters XML 1.0 forbids, plus unpaired surrogates (both would make Office refuse the file).
const INVALID_XML = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

export function xmlText(s: string): string {
  return s.replace(INVALID_XML, '�').replace(/[&<>"]/g, c => (c === '&' ? '&amp;' : c === '<' ? '&lt;' : c === '>' ? '&gt;' : '&quot;'));
}

const XML_HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
const REL_NS = 'http://schemas.openxmlformats.org/package/2006/relationships';
const OFFICE_REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';

function coreProps(title: string): string {
  return XML_HEAD + '<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">'
    + `<dc:title>${xmlText(title)}</dc:title><dc:creator>ChatGPT Lossless Exporter</dc:creator>`
    + `<dcterms:created xsi:type="dcterms:W3CDTF">${new Date().toISOString().replace(/\.\d+Z$/, 'Z')}</dcterms:created></cp:coreProperties>`;
}

// ---------------------------------------------------------------------------------------------
// XLSX

export const XLSX_MAX_CELL = 32767;
export const XLSX_MAX_ROWS = 1_048_576;
const TRUNCATED = ' …[truncated; full text in messages.jsonl]';

function xlsxCell(v: unknown, style = 0): string {
  const s = style ? ` s="${style}"` : '';
  if (v === null || v === undefined || v === '') return `<c${s}/>`;
  if (typeof v === 'number') return Number.isFinite(v) ? `<c${s}><v>${v}</v></c>` : `<c${s}/>`;
  if (typeof v === 'boolean') return `<c${s} t="b"><v>${v ? 1 : 0}</v></c>`;
  let t = String(v);
  if (t.length > XLSX_MAX_CELL) t = t.slice(0, XLSX_MAX_CELL - TRUNCATED.length) + TRUNCATED;
  // Inline strings are never evaluated as formulas, so no formula-injection guard is needed here.
  return `<c${s} t="inlineStr"><is><t xml:space="preserve">${xmlText(t)}</t></is></c>`;
}

/** One spreadsheet row as XML. Rows and cells are positioned sequentially (no r attributes). */
export function xlsxRow(values: readonly unknown[], style = 0): string {
  return `<row>${values.map(v => xlsxCell(v, style)).join('')}</row>`;
}

export interface XlsxSheet {
  /** Sheet tab name (≤31 characters, no []:*?/\ ). */
  name: string;
  columns: readonly string[];
  /** Data rows produced by xlsxRow(), as strings or Blobs. */
  rows: BlobPart[];
  rowCount: number;
  /** Column widths in characters. */
  widths?: number[];
}

function colName(i: number): string {
  let s = '';
  for (let n = i + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  return s;
}

function sheetName(name: string): string {
  return (name.replace(/[[\]:*?/\\]/g, ' ').trim() || 'Sheet').slice(0, 31);
}

const XLSX_STYLES = XML_HEAD + '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
  + '<fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts>'
  + '<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>'
  + '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>'
  + '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>'
  + '<cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/></cellXfs>'
  + '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>';

export async function buildXlsx(sheets: XlsxSheet[], title = 'ChatGPT archive'): Promise<Blob> {
  const z = new ZipWriter();
  const n = sheets.length;
  await z.add('[Content_Types].xml', XML_HEAD + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
    + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>'
    + '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>'
    + '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>'
    + '<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>'
    + sheets.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('')
    + '</Types>');
  await z.add('_rels/.rels', XML_HEAD + `<Relationships xmlns="${REL_NS}"><Relationship Id="rId1" Type="${OFFICE_REL}/officeDocument" Target="xl/workbook.xml"/>`
    + `<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/></Relationships>`);
  await z.add('docProps/core.xml', coreProps(title));
  const used = new Set<string>();
  const names = sheets.map(s => { let b = sheetName(s.name), k = b; for (let i = 2; used.has(k.toLowerCase()); i++) k = `${b.slice(0, 27)} (${i})`; used.add(k.toLowerCase()); return k; });
  await z.add('xl/workbook.xml', XML_HEAD + `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="${OFFICE_REL}"><sheets>`
    + names.map((nm, i) => `<sheet name="${xmlText(nm)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('') + '</sheets></workbook>');
  await z.add('xl/_rels/workbook.xml.rels', XML_HEAD + `<Relationships xmlns="${REL_NS}">`
    + sheets.map((_, i) => `<Relationship Id="rId${i + 1}" Type="${OFFICE_REL}/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('')
    + `<Relationship Id="rId${n + 1}" Type="${OFFICE_REL}/styles" Target="styles.xml"/></Relationships>`);
  await z.add('xl/styles.xml', XLSX_STYLES);
  for (const [i, s] of sheets.entries()) {
    const rows = Math.min(s.rowCount, XLSX_MAX_ROWS - 1);
    const lastCol = colName(Math.max(0, s.columns.length - 1));
    const cols = s.widths?.length ? `<cols>${s.widths.map((w, j) => `<col min="${j + 1}" max="${j + 1}" width="${w}" customWidth="1"/>`).join('')}</cols>` : '';
    const head = XML_HEAD + '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
      + `<dimension ref="A1:${lastCol}${rows + 1}"/>`
      + '<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>'
      + cols + '<sheetData>' + xlsxRow(s.columns, 1);
    const tail = `</sheetData><autoFilter ref="A1:${lastCol}${rows + 1}"/></worksheet>`;
    await z.addBlob(`xl/worksheets/sheet${i + 1}.xml`, new Blob([head, ...s.rows, tail]));
  }
  return z.finish();
}

// ---------------------------------------------------------------------------------------------
// SQL (SQLite script)

function sqlIdent(s: string): string { return `"${s.replace(/"/g, '""')}"`; }

export function sqlValue(v: unknown): string {
  if (v === null || v === undefined) return 'NULL';
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : 'NULL';
  if (typeof v === 'boolean') return v ? '1' : '0';
  // SQLite text literals cannot contain NUL; everything else is literal inside single quotes, except
  // carriage returns: tools that read the script in text mode would turn CRLF into LF, so CR is
  // written as char(13) and the text survives any newline translation.
  const parts = String(v).replace(/\u0000/g, '').split('\r').map(p => `'${p.replace(/'/g, "''")}'`);
  return parts.length === 1 ? parts[0] : `(${parts.join(' || char(13) || ')})`;
}

export function sqlInserts(table: string, columns: readonly string[], rows: Record<string, unknown>[]): string {
  let out = '';
  for (const r of rows) out += `INSERT INTO ${sqlIdent(table)} VALUES (${columns.map(c => sqlValue(r[c])).join(', ')});\n`;
  return out;
}

export function sqlCreate(table: string, columns: readonly string[], key?: string): string {
  // Untyped columns keep each value's own type (text, integer, real), like the JSON it came from.
  return `CREATE TABLE IF NOT EXISTS ${sqlIdent(table)} (${columns.map(c => sqlIdent(c) + (c === key ? ' PRIMARY KEY' : '')).join(', ')});\n`;
}

export function sqlScript(parts: { schema: string[]; data: BlobPart[]; indexes: string[] }): Blob {
  return new Blob([
    '-- ChatGPT archive as a SQLite script. Load with:  sqlite3 archive.db < archive.sql\n',
    'PRAGMA foreign_keys=OFF;\nBEGIN TRANSACTION;\n',
    ...parts.schema, ...parts.data, ...parts.indexes,
    'COMMIT;\n',
  ], { type: 'application/sql' });
}

// ---------------------------------------------------------------------------------------------
// DOCX

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === '#') {
      const cp = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });
}

interface RunFmt { b?: boolean; i?: boolean; strike?: boolean; code?: boolean; sup?: boolean; sub?: boolean; link?: boolean; color?: string }

const FORMAT_TAGS: Record<string, keyof RunFmt> = { b: 'b', strong: 'b', i: 'i', em: 'i', s: 'strike', del: 'strike', strike: 'strike', code: 'code', kbd: 'code', sup: 'sup', sub: 'sub' };
const DROP_TAGS = new Set(['span', 'u', 'ins', 'mark', 'small', 'a', 'div', 'p', 'details', 'summary', 'font', 'center', 'section', 'cite', 'abbr']);

class DocxWriter {
  private rels: string[] = [];
  private body: string[] = [];

  link(url: string): string {
    const id = `rIdL${this.rels.length + 1}`;
    this.rels.push(`<Relationship Id="${id}" Type="${OFFICE_REL}/hyperlink" Target="${xmlText(url)}" TargetMode="External"/>`);
    return id;
  }

  run(text: string, f: RunFmt): string {
    if (!text) return '';
    const pr = [
      f.link ? '<w:rStyle w:val="Hyperlink"/>' : f.code ? '<w:rStyle w:val="CodeChar"/>' : '',
      f.b ? '<w:b/>' : '', f.i ? '<w:i/>' : '', f.strike ? '<w:strike/>' : '',
      f.color ? `<w:color w:val="${f.color}"/>` : '',
      f.sup ? '<w:vertAlign w:val="superscript"/>' : f.sub ? '<w:vertAlign w:val="subscript"/>' : '',
    ].join('');
    const parts = text.split('\n');
    return `<w:r>${pr ? `<w:rPr>${pr}</w:rPr>` : ''}${parts.map((p, k) => (k ? '<w:br/>' : '') + (p ? `<w:t xml:space="preserve">${xmlText(p)}</w:t>` : '')).join('')}</w:r>`;
  }

  inline(tokens: Token[] | undefined, f: RunFmt = {}): string {
    let out = '';
    const fmt: RunFmt = { ...f };
    for (const t of tokens ?? []) {
      switch (t.type) {
        case 'text': {
          const tt = t as Tokens.Text;
          out += tt.tokens?.length ? this.inline(tt.tokens, fmt) : this.run(decodeEntities(tt.text), fmt);
          break;
        }
        case 'escape': out += this.run((t as Tokens.Escape).text, fmt); break;
        case 'strong': out += this.inline((t as Tokens.Strong).tokens, { ...fmt, b: true }); break;
        case 'em': out += this.inline((t as Tokens.Em).tokens, { ...fmt, i: true }); break;
        case 'del': out += this.inline((t as Tokens.Del).tokens, { ...fmt, strike: true }); break;
        case 'codespan': out += this.run((t as Tokens.Codespan).text, { ...fmt, code: true }); break;
        case 'br': out += '<w:r><w:br/></w:r>'; break;
        case 'link': {
          const l = t as Tokens.Link;
          const href = safeHref(l.href);
          const inner = this.inline(l.tokens, { ...fmt, link: !!href && /^(https?:|mailto:)/i.test(href) });
          out += href && /^(https?:|mailto:)/i.test(href) ? `<w:hyperlink r:id="${this.link(href)}" w:history="1">${inner}</w:hyperlink>` : inner;
          break;
        }
        case 'image': {
          const im = t as Tokens.Image;
          const href = safeHref(im.href);
          const label = `[image${im.text ? `: ${decodeEntities(im.text)}` : ''}]`;
          out += href && /^https?:/i.test(href) ? `<w:hyperlink r:id="${this.link(href)}" w:history="1">${this.run(label, { ...fmt, link: true })}</w:hyperlink>` : this.run(label + (href ? ` (${href})` : ''), { ...fmt, i: true });
          break;
        }
        case 'html': {
          // Inline HTML: map simple formatting tags, drop wrappers, keep anything else as literal text.
          const raw = (t as Tokens.HTML).text;
          const m = raw.match(/^<\s*(\/)?\s*([a-z][a-z0-9]*)\b[^>]*?(\/)?\s*>$/i);
          if (m) {
            const tag = m[2].toLowerCase();
            if (tag === 'br') { out += '<w:r><w:br/></w:r>'; break; }
            const key = FORMAT_TAGS[tag];
            if (key) { (fmt as any)[key] = !m[1]; break; }
            if (DROP_TAGS.has(tag)) break;
          }
          if (/^<!--[\s\S]*-->$/.test(raw)) break;
          out += this.run(raw, fmt);
          break;
        }
        default: {
          const anyT = t as any;
          if (Array.isArray(anyT.tokens)) out += this.inline(anyT.tokens, fmt);
          else if (typeof anyT.text === 'string') out += this.run(decodeEntities(anyT.text), fmt);
        }
      }
    }
    return out;
  }

  para(content: string, opts: { style?: string; indent?: number; hanging?: number; border?: boolean } = {}): void {
    const pr = [
      opts.style ? `<w:pStyle w:val="${opts.style}"/>` : '',
      opts.border ? '<w:pBdr><w:bottom w:val="single" w:sz="6" w:space="1" w:color="BFBFBF"/></w:pBdr>' : '',
      opts.indent ? `<w:ind w:left="${opts.indent}"${opts.hanging ? ` w:hanging="${opts.hanging}"` : ''}/>` : '',
    ].join('');
    this.body.push(`<w:p>${pr ? `<w:pPr>${pr}</w:pPr>` : ''}${content}</w:p>`);
  }

  blocks(tokens: Token[], ctx: { indent: number; quote: boolean }): void {
    for (const t of tokens) {
      switch (t.type) {
        case 'space': case 'def': break;
        case 'heading': {
          const h = t as Tokens.Heading;
          this.para(this.inline(h.tokens), { style: `Heading${Math.min(4, h.depth)}` });
          break;
        }
        case 'paragraph': this.para(this.inline((t as Tokens.Paragraph).tokens), { style: ctx.quote ? 'Quote' : undefined, indent: ctx.indent || undefined }); break;
        case 'text': {
          const tt = t as Tokens.Text;
          this.para(tt.tokens?.length ? this.inline(tt.tokens) : this.run(decodeEntities(tt.text), {}), { indent: ctx.indent || undefined });
          break;
        }
        case 'code': {
          const c = t as Tokens.Code;
          if (c.lang) this.para(this.run(c.lang, { color: '808080' }), { style: 'CodeLabel', indent: ctx.indent || undefined });
          this.para(this.run(c.text, {}), { style: 'Code', indent: ctx.indent || undefined });
          break;
        }
        case 'blockquote': this.blocks((t as Tokens.Blockquote).tokens, { ...ctx, quote: true }); break;
        case 'hr': this.para('', { border: true }); break;
        case 'list': this.list(t as Tokens.List, ctx); break;
        case 'table': this.table(t as Tokens.Table, ctx); break;
        case 'html': {
          const raw = (t as Tokens.HTML).text;
          if (/^\s*<!--[\s\S]*-->\s*$/.test(raw)) break;
          const summary = raw.match(/<summary[^>]*>([\s\S]*?)<\/summary>/i);
          const text = decodeEntities((summary ? summary[1] : raw).replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '')).trim();
          if (text) this.para(this.run(text, summary ? { b: true, color: '595959' } : {}), { indent: ctx.indent || undefined });
          break;
        }
        default: {
          const anyT = t as any;
          if (Array.isArray(anyT.tokens)) this.blocks(anyT.tokens, ctx);
          else if (typeof anyT.text === 'string' && anyT.text.trim()) this.para(this.run(decodeEntities(anyT.text), {}), { indent: ctx.indent || undefined });
        }
      }
    }
  }

  list(l: Tokens.List, ctx: { indent: number; quote: boolean }): void {
    const indent = ctx.indent + 360;
    let n = typeof l.start === 'number' ? l.start : Number(l.start) || 1;
    for (const item of l.items) {
      const marker = item.task ? (item.checked ? '☑ ' : '☐ ') : l.ordered ? `${n++}. ` : '• ';
      let first = true;
      for (const t of item.tokens) {
        if (t.type === 'checkbox') continue;
        if (first && (t.type === 'text' || t.type === 'paragraph')) {
          const tt = t as Tokens.Text | Tokens.Paragraph;
          this.para(this.run(marker, {}) + (tt.tokens?.length ? this.inline(tt.tokens) : this.run(decodeEntities(tt.text), {})), { indent, hanging: 360, style: ctx.quote ? 'Quote' : undefined });
          first = false;
        } else {
          if (first) { this.para(this.run(marker.trim(), {}), { indent, hanging: 360 }); first = false; }
          this.blocks([t], { ...ctx, indent });
        }
      }
      if (first) this.para(this.run(marker.trim(), {}), { indent, hanging: 360 });
    }
  }

  table(t: Tokens.Table, ctx: { indent: number }): void {
    const cell = (c: Tokens.TableCell, header: boolean) => `<w:tc><w:tcPr><w:tcW w:w="0" w:type="auto"/>${header ? '<w:shd w:val="clear" w:color="auto" w:fill="F2F2F2"/>' : ''}</w:tcPr><w:p>${this.inline(c.tokens, header ? { b: true } : {})}</w:p></w:tc>`;
    const border = (s: string) => `<w:${s} w:val="single" w:sz="4" w:space="0" w:color="BFBFBF"/>`;
    const cols = t.header.length;
    this.body.push('<w:tbl><w:tblPr><w:tblW w:w="5000" w:type="pct"/>'
      + (ctx.indent ? `<w:tblInd w:w="${ctx.indent}" w:type="dxa"/>` : '')
      + `<w:tblBorders>${['top', 'left', 'bottom', 'right', 'insideH', 'insideV'].map(border).join('')}</w:tblBorders>`
      + '<w:tblCellMar><w:left w:w="80" w:type="dxa"/><w:right w:w="80" w:type="dxa"/></w:tblCellMar></w:tblPr>'
      + `<w:tblGrid>${Array.from({ length: cols }, () => `<w:gridCol w:w="${Math.floor(9000 / Math.max(1, cols))}"/>`).join('')}</w:tblGrid>`
      + `<w:tr><w:trPr><w:tblHeader/></w:trPr>${t.header.map(c => cell(c, true)).join('')}</w:tr>`
      + t.rows.map(r => `<w:tr>${Array.from({ length: cols }, (_, i) => r[i] ? cell(r[i], false) : '<w:tc><w:p/></w:tc>').join('')}</w:tr>`).join('')
      + '</w:tbl>');
    this.body.push('<w:p/>'); // Word needs a paragraph between consecutive tables
  }

  documentXml(): string {
    return XML_HEAD + `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="${OFFICE_REL}"><w:body>`
      + this.body.join('')
      + '<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/></w:sectPr>'
      + '</w:body></w:document>';
  }

  relsXml(): string {
    return XML_HEAD + `<Relationships xmlns="${REL_NS}"><Relationship Id="rIdStyles" Type="${OFFICE_REL}/styles" Target="styles.xml"/>${this.rels.join('')}</Relationships>`;
  }

  addTitle(title: string, subtitle?: string): void {
    this.para(this.run(title, {}), { style: 'Title' });
    if (subtitle) this.para(this.run(subtitle, { color: '595959' }));
  }
}

const DOCX_STYLES = XML_HEAD + '<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
  + '<w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:eastAsia="Calibri" w:cs="Calibri"/><w:sz w:val="22"/><w:szCs w:val="22"/><w:lang w:val="en-US"/></w:rPr></w:rPrDefault>'
  + '<w:pPrDefault><w:pPr><w:spacing w:after="120" w:line="276" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults>'
  + '<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style>'
  + '<w:style w:type="paragraph" w:styleId="Title"><w:name w:val="Title"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:spacing w:after="80"/></w:pPr><w:rPr><w:sz w:val="48"/><w:szCs w:val="48"/></w:rPr></w:style>'
  + [1, 2, 3, 4].map(d => `<w:style w:type="paragraph" w:styleId="Heading${d}"><w:name w:val="heading ${d}"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:keepNext/><w:spacing w:before="${[360, 280, 240, 200][d - 1]}" w:after="80"/><w:outlineLvl w:val="${d - 1}"/></w:pPr><w:rPr><w:b/><w:sz w:val="${[36, 30, 26, 23][d - 1]}"/><w:szCs w:val="${[36, 30, 26, 23][d - 1]}"/></w:rPr></w:style>`).join('')
  + '<w:style w:type="paragraph" w:styleId="Code"><w:name w:val="Code"/><w:basedOn w:val="Normal"/><w:pPr><w:shd w:val="clear" w:color="auto" w:fill="F4F4F4"/><w:spacing w:after="160" w:line="240" w:lineRule="auto"/><w:ind w:left="120" w:right="120"/></w:pPr><w:rPr><w:rFonts w:ascii="Consolas" w:hAnsi="Consolas" w:cs="Consolas"/><w:sz w:val="19"/><w:szCs w:val="19"/></w:rPr></w:style>'
  + '<w:style w:type="paragraph" w:styleId="CodeLabel"><w:name w:val="Code Label"/><w:basedOn w:val="Normal"/><w:pPr><w:keepNext/><w:spacing w:after="0"/></w:pPr><w:rPr><w:sz w:val="17"/></w:rPr></w:style>'
  + '<w:style w:type="paragraph" w:styleId="Quote"><w:name w:val="Quote"/><w:basedOn w:val="Normal"/><w:pPr><w:pBdr><w:left w:val="single" w:sz="12" w:space="8" w:color="BFBFBF"/></w:pBdr><w:ind w:left="240"/></w:pPr><w:rPr><w:color w:val="404040"/></w:rPr></w:style>'
  + '<w:style w:type="character" w:styleId="CodeChar"><w:name w:val="Inline Code"/><w:rPr><w:rFonts w:ascii="Consolas" w:hAnsi="Consolas" w:cs="Consolas"/><w:sz w:val="20"/><w:shd w:val="clear" w:color="auto" w:fill="F0F0F0"/></w:rPr></w:style>'
  + '<w:style w:type="character" w:styleId="Hyperlink"><w:name w:val="Hyperlink"/><w:rPr><w:color w:val="0563C1"/><w:u w:val="single"/></w:rPr></w:style>'
  + '</w:styles>';

/** Converts Markdown (as produced by the Markdown renderer) into a Word document. */
export async function buildDocx(markdown: string, opts: { title: string; subtitle?: string }): Promise<Blob> {
  const w = new DocxWriter();
  const tokens = new Marked({ gfm: true }).lexer(markdown);
  // A leading "# Title" (as the conversation renderer writes) becomes the document title.
  const first = tokens.findIndex(t => t.type !== 'space');
  const h1 = first >= 0 && tokens[first].type === 'heading' && (tokens[first] as Tokens.Heading).depth === 1 ? tokens[first] as Tokens.Heading : null;
  if (h1) {
    w.para(w.inline(h1.tokens), { style: 'Title' });
    tokens.splice(first, 1);
    if (opts.subtitle) w.para(w.run(opts.subtitle, { color: '595959' }));
  } else w.addTitle(opts.title, opts.subtitle);
  w.blocks(tokens, { indent: 0, quote: false });
  const z = new ZipWriter();
  await z.add('[Content_Types].xml', XML_HEAD + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
    + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>'
    + '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>'
    + '<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>'
    + '<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/></Types>');
  await z.add('_rels/.rels', XML_HEAD + `<Relationships xmlns="${REL_NS}"><Relationship Id="rId1" Type="${OFFICE_REL}/officeDocument" Target="word/document.xml"/>`
    + `<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/></Relationships>`);
  await z.add('docProps/core.xml', coreProps(opts.title));
  await z.add('word/document.xml', w.documentXml());
  await z.add('word/styles.xml', DOCX_STYLES);
  await z.add('word/_rels/document.xml.rels', w.relsXml());
  return z.finish();
}
