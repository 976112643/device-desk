// 纯 JS 解析 APK 内的二进制 AndroidManifest.xml（AXML）与 resources.arsc，
// 用于在电脑端得到应用的显示名称与图标文件路径，无需下载整个 APK。

const CHUNK_STRING_POOL = 0x0001;
const CHUNK_TABLE = 0x0002;
const CHUNK_XML = 0x0003;
const CHUNK_XML_START_ELEMENT = 0x0102;
const CHUNK_XML_RESOURCE_MAP = 0x0180;
const CHUNK_TABLE_PACKAGE = 0x0200;
const CHUNK_TABLE_TYPE = 0x0201;

export const TYPE_REFERENCE = 0x01;
export const TYPE_STRING = 0x03;
export const TYPE_DYNAMIC_REFERENCE = 0x07;

export const ATTR_LABEL = 0x01010001;
export const ATTR_ICON = 0x01010002;
export const ATTR_ROUND_ICON = 0x0101052c;
export const ATTR_DRAWABLE = 0x01010199;

const utf8Decoder = new TextDecoder("utf-8");

interface StringPool {
  strings: (string | null)[];
}

function readStringPool(buf: Uint8Array, off: number): StringPool {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const headerSize = dv.getUint16(off + 2, true);
  const stringCount = dv.getUint32(off + 8, true);
  const flags = dv.getUint32(off + 16, true);
  const stringsStart = dv.getUint32(off + 20, true);
  const isUtf8 = (flags & 0x100) !== 0;
  const strings: (string | null)[] = new Array(stringCount);
  const base = off + stringsStart;
  for (let i = 0; i < stringCount; i++) {
    const rel = dv.getUint32(off + headerSize + i * 4, true);
    if (rel === 0xffffffff) {
      strings[i] = null;
      continue;
    }
    let p = base + rel;
    if (isUtf8) {
      // u8/u16 char length
      let len = buf[p++]!;
      if (len & 0x80) {
        len = ((len & 0x7f) << 8) | buf[p++]!;
      }
      // u8/u16 byte length
      let blen = buf[p++]!;
      if (blen & 0x80) {
        blen = ((blen & 0x7f) << 8) | buf[p++]!;
      }
      strings[i] = utf8Decoder.decode(buf.subarray(p, p + blen));
    } else {
      let len = dv.getUint16(p, true);
      p += 2;
      if (len & 0x8000) {
        len = ((len & 0x7fff) << 16) | dv.getUint16(p, true);
        p += 2;
      }
      let s = "";
      for (let k = 0; k < len; k++) {
        s += String.fromCharCode(dv.getUint16(p + k * 2, true));
      }
      strings[i] = s;
    }
  }
  return { strings };
}

export interface AxmlAttr {
  ns: string | null;
  name: string;
  resId: number;
  rawValue: number;
  /** Res_value.dataType */
  dataType: number;
  /** Res_value.data（字符串为字符串池索引，引用为资源 ID） */
  data: number;
}

export interface AxmlElement {
  name: string;
  attrs: AxmlAttr[];
}

export interface AxmlDoc {
  strings: (string | null)[];
  elements: AxmlElement[];
  resourceMap: number[];
}

export function parseAxml(buf: Uint8Array): AxmlDoc {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const doc: AxmlDoc = { strings: [], elements: [], resourceMap: [] };
  let off = dv.getUint16(2, true) || 8;
  const total = dv.getUint32(4, true) || buf.length;
  let resMap: number[] = [];
  let strings: (string | null)[] = [];
  while (off + 8 <= Math.min(total, buf.length)) {
    const type = dv.getUint16(off, true);
    const headerSize = dv.getUint16(off + 2, true);
    const size = dv.getUint32(off + 4, true);
    if (size < 8) break;
    if (type === CHUNK_STRING_POOL) {
      strings = readStringPool(buf, off).strings;
      doc.strings = strings;
    } else if (type === CHUNK_XML_RESOURCE_MAP) {
      const n = Math.floor((size - headerSize) / 4);
      resMap = [];
      for (let i = 0; i < n; i++) resMap.push(dv.getUint32(off + headerSize + i * 4, true));
      doc.resourceMap = resMap;
    } else if (type === CHUNK_XML_START_ELEMENT) {
      const ext = off + headerSize;
      const nameIdx = dv.getUint32(ext + 4, true);
      const attrStart = dv.getUint16(ext + 8, true);
      const attrSize = dv.getUint16(ext + 10, true) || 20;
      const attrCount = dv.getUint16(ext + 12, true);
      const attrs: AxmlAttr[] = [];
      for (let i = 0; i < attrCount; i++) {
        const a = ext + attrStart + i * attrSize;
        const nsIdx = dv.getUint32(a, true);
        const anameIdx = dv.getUint32(a + 4, true);
        const rawValue = dv.getUint32(a + 8, true);
        const dataType = buf[a + 15]!;
        const data = dv.getUint32(a + 16, true);
        attrs.push({
          ns: nsIdx !== 0xffffffff ? (strings[nsIdx] ?? null) : null,
          name: strings[anameIdx] ?? "",
          resId: anameIdx < resMap.length ? resMap[anameIdx]! : 0,
          rawValue,
          dataType,
          data,
        });
      }
      doc.elements.push({ name: strings[nameIdx] ?? "", attrs });
    }
    off += size;
  }
  return doc;
}

export interface ManifestInfo {
  label?: { dataType: number; data: number };
  icon?: { dataType: number; data: number };
}

/** 从 AndroidManifest.xml 中取 <application> 的 label / icon 属性 */
export function parseManifest(xml: AxmlDoc): ManifestInfo {
  const app = xml.elements.find((e) => e.name === "application");
  const out: ManifestInfo = {};
  if (!app) return out;
  for (const a of app.attrs) {
    if (a.resId === ATTR_LABEL) out.label = { dataType: a.dataType, data: a.data };
    else if (a.resId === ATTR_ICON) out.icon = { dataType: a.dataType, data: a.data };
  }
  return out;
}

/** 取 XML 中所有引用类属性的资源 ID（用于 adaptive-icon 等图标 XML） */
export function collectReferences(xml: AxmlDoc): { name: string; resId: number; ref: number }[] {
  const out: { name: string; resId: number; ref: number }[] = [];
  for (const el of xml.elements) {
    for (const a of el.attrs) {
      if (a.dataType === TYPE_REFERENCE || a.dataType === TYPE_DYNAMIC_REFERENCE) {
        out.push({ name: a.name, resId: a.resId, ref: a.data });
      }
    }
  }
  return out;
}

export function axmlString(xml: AxmlDoc, value: { dataType: number; data: number; rawValue?: number }): string | undefined {
  if (value.dataType === TYPE_STRING) {
    const s = xml.strings[value.data];
    return s ?? undefined;
  }
  return undefined;
}

/* ============================== resources.arsc ============================== */

interface TypeCandidate {
  pkgId: number;
  typeId: number;
  entry: number;
  density: number;
  sdk: number;
  dataType: number;
  data: number;
  complex: boolean;
}

export interface IconCandidate {
  path: string;
  density: number;
  sdk: number;
}

interface TableType {
  typeId: number;
  density: number;
  sdk: number;
  flags: number;
  entryCount: number;
  entriesStart: number;
  offsetsAt: number;
  chunkStart: number;
}

export class ArscTable {
  private strings: (string | null)[] = [];
  private types: (TableType & { pkgId: number })[] = [];
  private buf: Uint8Array;
  private dv: DataView;

  constructor(buf: Uint8Array) {
    this.buf = buf;
    this.dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    this.parse();
  }

  private parse() {
    const dv = this.dv;
    const buf = this.buf;
    if (dv.getUint16(0, true) !== CHUNK_TABLE) return;
    const headerSize = dv.getUint16(2, true);
    const total = Math.min(dv.getUint32(4, true), buf.length);
    let off = headerSize;
    while (off + 8 <= total) {
      const type = dv.getUint16(off, true);
      const hs = dv.getUint16(off + 2, true);
      const size = dv.getUint32(off + 4, true);
      if (size < 8) break;
      if (type === CHUNK_STRING_POOL) {
        this.strings = readStringPool(buf, off).strings;
      } else if (type === CHUNK_TABLE_PACKAGE) {
        this.parsePackage(off, hs, size);
      }
      off += size;
    }
  }

  private parsePackage(off: number, hs: number, size: number) {
    const dv = this.dv;
    const pkgId = dv.getUint32(off + 8, true);
    const end = Math.min(off + size, this.buf.length);
    let c = off + hs;
    while (c + 8 <= end) {
      const type = dv.getUint16(c, true);
      const chs = dv.getUint16(c + 2, true);
      const csz = dv.getUint32(c + 4, true);
      if (csz < 8) break;
      if (type === CHUNK_TABLE_TYPE) {
        const id = this.buf[c + 8]!;
        const flags = this.buf[c + 9]!;
        const entryCount = dv.getUint32(c + 12, true);
        const entriesStart = dv.getUint32(c + 16, true);
        const configOff = c + 20;
        const density = dv.getUint16(configOff + 14, true);
        const sdk = dv.getUint16(configOff + 24, true);
        this.types.push({
          pkgId,
          typeId: id,
          density,
          sdk,
          flags,
          entryCount,
          entriesStart,
          chunkStart: c,
          offsetsAt: c + chs,
        });
      }
      c += csz;
    }
  }

  private readEntry(tt: TableType & { pkgId: number }, entryIdx: number): { dataType: number; data: number; complex: boolean } | null {
    const dv = this.dv;
    const buf = this.buf;
    let entryOffset = -1;
    if (tt.flags & 0x01) {
      // sparse: ResTable_sparseTypeEntry { u16 idx; u16 offset(/4) }
      const n = tt.entryCount;
      for (let i = 0; i < n; i++) {
        const p = tt.offsetsAt + i * 4;
        const idx = dv.getUint16(p, true);
        if (idx === entryIdx) {
          entryOffset = dv.getUint16(p + 2, true) * 4;
          break;
        }
        if (idx > entryIdx) break;
      }
    } else if (tt.flags & 0x02) {
      // 16-bit offsets
      if (entryIdx >= tt.entryCount) return null;
      const v = dv.getUint16(tt.offsetsAt + entryIdx * 2, true);
      if (v !== 0xffff) entryOffset = v * 4;
    } else {
      if (entryIdx >= tt.entryCount) return null;
      const v = dv.getUint32(tt.offsetsAt + entryIdx * 4, true);
      if (v !== 0xffffffff) entryOffset = v;
    }
    if (entryOffset < 0) return null;
    const p = tt.chunkStart + tt.entriesStart + entryOffset;
    if (p + 8 > buf.length) return null;
    const eSize = dv.getUint16(p, true);
    const eFlags = dv.getUint16(p + 2, true);
    if (eFlags & 0x0001) {
      // complex (bag) entry
      return { dataType: 0, data: 0, complex: true };
    }
    if (eFlags & 0x0008) {
      // FLAG_COMPACT: 8 字节紧凑条目
      // u16 size: 低字节为数据类型？按 AOSP：key= u16 at p+4 高位、flags 低字节为 dataType
      // 布局：u16 key(upper?); 这里按 AOSP 实际字段解析：u16 size(数据类型)?? 保守处理：跳过，避免误读
      return null;
    }
    const vp = p + eSize;
    if (vp + 8 > buf.length) return null;
    const dataType = buf[vp + 3]!;
    const data = dv.getUint32(vp + 4, true);
    return { dataType, data, complex: false };
  }

  private candidatesFor(resId: number): TypeCandidate[] {
    const pkgId = (resId >>> 24) & 0xff;
    const typeId = (resId >>> 16) & 0xff;
    const entry = resId & 0xffff;
    const out: TypeCandidate[] = [];
    for (const tt of this.types) {
      if (tt.typeId !== typeId) continue;
      if (pkgId !== 0 && tt.pkgId !== pkgId) continue;
      const v = this.readEntry(tt, entry);
      if (!v || v.complex) continue;
      out.push({
        pkgId: tt.pkgId,
        typeId,
        entry,
        density: tt.density,
        sdk: tt.sdk,
        dataType: v.dataType,
        data: v.data,
        complex: false,
      });
    }
    return out;
  }

  /** 解析字符串资源（跟随引用链）。可传入多组候选（如不同配置），按简单值优先 */
  resolveString(resId: number, depth = 0): string | undefined {
    if (depth > 6) return undefined;
    const cands = this.candidatesFor(resId);
    if (!cands.length) return undefined;
    // 优先默认配置（density=0 & sdk=0）
    cands.sort((a, b) => (a.density + a.sdk) - (b.density + b.sdk));
    for (const c of cands) {
      if (c.dataType === TYPE_STRING) {
        const s = this.strings[c.data];
        if (s != null) return s;
      } else if (c.dataType === TYPE_REFERENCE || c.dataType === TYPE_DYNAMIC_REFERENCE) {
        const s = this.resolveString(c.data, depth + 1);
        if (s != null) return s;
      }
    }
    return undefined;
  }

  /** 将资源 ID 解析为图片文件路径候选；只返回非 XML 的图片（png/webp/jpg） */
  resolveImagePaths(resId: number, depth = 0): IconCandidate[] {
    if (depth > 5) return [];
    const out: IconCandidate[] = [];
    const seen = new Set<number>();
    const walk = (id: number, d: number) => {
      if (d > 5 || seen.has(id)) return;
      seen.add(id);
      for (const c of this.candidatesFor(id)) {
        if (c.dataType === TYPE_STRING) {
          const p = this.strings[c.data];
          if (p && /\.(png|webp|jpe?g)$/i.test(p)) {
            out.push({ path: p, density: c.density, sdk: c.sdk });
          }
        } else if (c.dataType === TYPE_REFERENCE || c.dataType === TYPE_DYNAMIC_REFERENCE) {
          walk(c.data, d + 1);
        }
      }
    };
    walk(resId, depth);
    return out;
  }

  /** 将资源 ID 解析为 XML 文件路径候选（adaptive icon 等） */
  resolveXmlPaths(resId: number, depth = 0): string[] {
    const out: string[] = [];
    const seen = new Set<number>();
    const walk = (id: number, d: number) => {
      if (d > 5 || seen.has(id)) return;
      seen.add(id);
      for (const c of this.candidatesFor(id)) {
        if (c.dataType === TYPE_STRING) {
          const p = this.strings[c.data];
          if (p && /\.xml$/i.test(p)) out.push(p);
        } else if (c.dataType === TYPE_REFERENCE || c.dataType === TYPE_DYNAMIC_REFERENCE) {
          walk(c.data, d + 1);
        }
      }
    };
    walk(resId, depth);
    return out;
  }
}

/** 按目标密度挑选最合适的图片路径 */
export function pickBestIcon(paths: IconCandidate[], targetDensity = 480): IconCandidate | undefined {
  if (!paths.length) return undefined;
  const unique = new Map<string, IconCandidate>();
  for (const p of paths) {
    const old = unique.get(p.path);
    if (!old || p.density > old.density) unique.set(p.path, p);
  }
  const list = [...unique.values()];
  list.sort((a, b) => {
    const da = Math.abs((a.density || 0) - targetDensity);
    const db = Math.abs((b.density || 0) - targetDensity);
    if (da !== db) return da - db;
    return (b.density || 0) - (a.density || 0);
  });
  return list[0];
}

/** 探测图片 MIME（按文件头） */
export function sniffImageMime(buf: Uint8Array): string {
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return "image/png";
  if (buf.length >= 12 && buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46 && buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50) return "image/webp";
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
  return "application/octet-stream";
}