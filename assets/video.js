// PepperStitch - the fast video export.
//
// MediaRecorder records the canvas against the wall clock, so a clip takes its
// own length to export.  This file does it off the clock instead: the source
// clips are demuxed by hand, decoded with WebCodecs, composited frame by frame
// as fast as the machine allows, encoded again and muxed into a WebM file.
//
// Loaded after app.js and uses its globals (state, host, the painting
// functions).  Everything here is one job: reading containers, writing one,
// and the frame loop between them.

const FAST_FPS = 30;

// ---------------------------------------------------------------------------
//  Bytes
// ---------------------------------------------------------------------------

function byteU16(bytes, at) {
  return ((bytes[at] << 8) | bytes[at + 1]) >>> 0;
}

function byteU32(bytes, at) {
  return ((bytes[at] << 24) | (bytes[at + 1] << 16) | (bytes[at + 2] << 8) | bytes[at + 3]) >>> 0;
}

function byteU64(bytes, at) {
  return byteU32(bytes, at) * 4294967296 + byteU32(bytes, at + 4);
}

function byteTag(bytes, at) {
  return String.fromCharCode(bytes[at], bytes[at + 1], bytes[at + 2], bytes[at + 3]);
}

function concatBytes(parts) {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

// ---------------------------------------------------------------------------
//  MP4 (ISO BMFF)
//
//  Only what a video track needs: the sample tables say where each encoded
//  sample is and when it plays, and avcC is handed to the decoder unchanged.
// ---------------------------------------------------------------------------

function mp4Boxes(bytes, start, end) {
  const list = [];
  let at = start;
  while (at + 8 <= end) {
    let size = byteU32(bytes, at);
    const type = byteTag(bytes, at + 4);
    let header = 8;
    if (size === 1) {
      size = byteU64(bytes, at + 8);
      header = 16;
    } else if (size === 0) {
      size = end - at;
    }
    if (size < header || at + size > end) break;
    list.push({ type, start: at + header, end: at + size });
    at += size;
  }
  return list;
}

function mp4Child(bytes, parent, type) {
  return mp4Boxes(bytes, parent.start, parent.end).find((box) => box.type === type) || null;
}

function mp4Children(bytes, parent, type) {
  return mp4Boxes(bytes, parent.start, parent.end).filter((box) => box.type === type);
}

function demuxMp4(bytes) {
  const moov = mp4Boxes(bytes, 0, bytes.length).find((box) => box.type === 'moov');
  if (!moov) throw new Error('the video has no index');

  for (const trak of mp4Children(bytes, moov, 'trak')) {
    const mdia = mp4Child(bytes, trak, 'mdia');
    if (!mdia) continue;
    const hdlr = mp4Child(bytes, mdia, 'hdlr');
    if (!hdlr || byteTag(bytes, hdlr.start + 8) !== 'vide') continue;

    const mdhd = mp4Child(bytes, mdia, 'mdhd');
    const wide = bytes[mdhd.start] === 1;
    const timescale = wide ? byteU32(bytes, mdhd.start + 20) : byteU32(bytes, mdhd.start + 12);
    const trackDuration = wide ? byteU64(bytes, mdhd.start + 24) : byteU32(bytes, mdhd.start + 16);

    // The track header says how the picture is meant to be turned and where
    // the presentation starts.  <video> applies both; a raw decoder does not.
    let rotation = 0;
    const tkhd = mp4Child(bytes, trak, 'tkhd');
    if (tkhd) {
      const matrix = tkhd.start + (bytes[tkhd.start] === 1 ? 52 : 40);
      const fixed = (at) => {
        const raw = byteU32(bytes, at);
        return (raw > 0x7fffffff ? raw - 4294967296 : raw) / 65536;
      };
      const a = fixed(matrix);
      const b = fixed(matrix + 4);
      const angle = Math.round((Math.atan2(b, a) * 180) / Math.PI);
      rotation = ((angle % 360) + 360) % 360;
      if (rotation % 90 !== 0) rotation = 0;   // a skew is not a rotation
    }

    // An edit list trims the presentation: the first entry with a real media
    // time says where the picture actually starts.
    let editOffset = 0;
    const edts = mp4Child(bytes, trak, 'edts');
    const elst = edts ? mp4Child(bytes, edts, 'elst') : null;
    if (elst) {
      const version = bytes[elst.start];
      const count = byteU32(bytes, elst.start + 4);
      const step = version === 1 ? 20 : 12;
      for (let i = 0; i < count; i++) {
        const at = elst.start + 8 + i * step;
        const mediaTime = version === 1 ? byteU64(bytes, at + 8) : byteU32(bytes, at + 4);
        if (mediaTime > 0 && mediaTime < 0x7fffffffffff) {
          editOffset = mediaTime;
          break;
        }
      }
    }

    const minf = mp4Child(bytes, mdia, 'minf');
    const stbl = mp4Child(bytes, minf, 'stbl');
    const stsd = mp4Child(bytes, stbl, 'stsd');
    const entryAt = stsd.start + 8;
    const entrySize = byteU32(bytes, entryAt);
    const entryType = byteTag(bytes, entryAt + 4);
    const entry = { start: entryAt + 8, end: entryAt + entrySize };
    const width = byteU16(bytes, entry.start + 24);
    const height = byteU16(bytes, entry.start + 26);

    let codec = null;
    let description = null;
    if (entryType === 'avc1' || entryType === 'avc3') {
      const avcc = mp4Boxes(bytes, entry.start + 78, entry.end).find((box) => box.type === 'avcC');
      if (!avcc) throw new Error('the video has no decoder configuration');
      const hex = (n) => n.toString(16).padStart(2, '0');
      codec = `avc1.${hex(bytes[avcc.start + 1])}${hex(bytes[avcc.start + 2])}${hex(bytes[avcc.start + 3])}`;
      description = bytes.subarray(avcc.start, avcc.end);
    } else {
      throw new Error(`the video codec ${entryType} is not supported`);
    }

    const box = (type) => mp4Child(bytes, stbl, type);

    const stts = [];
    {
      const sttsBox = box('stts');
      const count = byteU32(bytes, sttsBox.start + 4);
      for (let i = 0; i < count; i++) {
        stts.push([byteU32(bytes, sttsBox.start + 8 + i * 8), byteU32(bytes, sttsBox.start + 12 + i * 8)]);
      }
    }

    const ctts = [];
    {
      const cttsBox = box('ctts');
      if (cttsBox) {
        const signed = bytes[cttsBox.start] === 1;
        const count = byteU32(bytes, cttsBox.start + 4);
        for (let i = 0; i < count; i++) {
          let offset = byteU32(bytes, cttsBox.start + 12 + i * 8);
          if (signed && offset > 0x7fffffff) offset -= 4294967296;
          ctts.push([byteU32(bytes, cttsBox.start + 8 + i * 8), offset]);
        }
      }
    }

    const stsz = box('stsz');
    const uniform = byteU32(bytes, stsz.start + 4);
    const sampleCount = byteU32(bytes, stsz.start + 8);
    const sizes = new Array(sampleCount);
    for (let i = 0; i < sampleCount; i++) {
      sizes[i] = uniform || byteU32(bytes, stsz.start + 12 + i * 4);
    }

    const stsc = [];
    {
      const stscBox = box('stsc');
      const count = byteU32(bytes, stscBox.start + 4);
      for (let i = 0; i < count; i++) {
        stsc.push({
          first: byteU32(bytes, stscBox.start + 8 + i * 12),
          perChunk: byteU32(bytes, stscBox.start + 12 + i * 12),
        });
      }
    }

    const wideOffsets = !!box('co64');
    const offsetsBox = box('co64') || box('stco');
    const chunkOffsets = [];
    {
      const count = byteU32(bytes, offsetsBox.start + 4);
      for (let i = 0; i < count; i++) {
        chunkOffsets.push(wideOffsets
          ? byteU64(bytes, offsetsBox.start + 8 + i * 8)
          : byteU32(bytes, offsetsBox.start + 8 + i * 4));
      }
    }

    const sync = new Set();
    {
      const stssBox = box('stss');
      if (stssBox) {
        const count = byteU32(bytes, stssBox.start + 4);
        for (let i = 0; i < count; i++) sync.add(byteU32(bytes, stssBox.start + 8 + i * 4));
      }
    }

    const decodeTimes = [];
    let time = 0;
    for (const [count, delta] of stts) {
      for (let i = 0; i < count; i++) {
        decodeTimes.push(time);
        time += delta;
      }
    }
    const compositionOffsets = [];
    for (const [count, offset] of ctts) {
      for (let i = 0; i < count; i++) compositionOffsets.push(offset);
    }
    const tailDelta = stts.length ? stts[stts.length - 1][1] : 0;

    const samples = [];
    let index = 0;
    for (let chunk = 0; chunk < chunkOffsets.length && index < sampleCount; chunk++) {
      let perChunk = 0;
      for (const entry of stsc) {
        if (entry.first <= chunk + 1) perChunk = entry.perChunk;
      }
      let offset = chunkOffsets[chunk];
      for (let i = 0; i < perChunk && index < sampleCount; i++, index++) {
        const delta = (decodeTimes[index + 1] ?? decodeTimes[index] + tailDelta) - decodeTimes[index];
        samples.push({
          data: bytes.subarray(offset, offset + sizes[index]),
          timestamp: Math.round(((decodeTimes[index] + (compositionOffsets[index] || 0) - editOffset) * 1e6) / timescale),
          duration: Math.round((delta * 1e6) / timescale),
          key: sync.size ? sync.has(index + 1) : true,
        });
        offset += sizes[index];
      }
    }

    // An edit that trims more than the start would leave has to keep its
    // frames in order and on the timeline, so the whole track is shifted up
    // until the first frame sits at zero.
    if (samples.length) {
      const first = Math.min(...samples.map((sample) => sample.timestamp));
      if (first < 0) for (const sample of samples) sample.timestamp -= first;
    }

    return {
      codec,
      description,
      width,
      height,
      rotation,
      duration: timescale ? trackDuration / timescale : 0,
      samples,
    };
  }
  throw new Error('the video has no picture track');
}

// ---------------------------------------------------------------------------
//  WebM / Matroska
// ---------------------------------------------------------------------------

const EBML_HEADER = 0x1a45dfa3;
const EBML_SEGMENT = 0x18538067;
const EBML_INFO = 0x1549a966;
const EBML_TIMESCALE = 0x2ad7b1;
const EBML_TRACKS = 0x1654ae6b;
const EBML_TRACK_ENTRY = 0xae;
const EBML_TRACK_NUMBER = 0xd7;
const EBML_TRACK_TYPE = 0x83;
const EBML_CODEC_ID = 0x86;
const EBML_CODEC_PRIVATE = 0x63a2;
const EBML_VIDEO = 0xe0;
const EBML_PIXEL_WIDTH = 0xb0;
const EBML_PIXEL_HEIGHT = 0xba;
const EBML_CLUSTER = 0x1f43b675;
const EBML_CLUSTER_TIME = 0xe7;
const EBML_SIMPLE_BLOCK = 0xa3;

// An EBML variable-length integer.  `keepMarker` keeps the length bits, which
// is how element ids are written; sizes drop them.
function ebmlVint(bytes, at, end, keepMarker = false) {
  if (at >= end) return null;
  const first = bytes[at];
  let length = 1;
  let mask = 0x80;
  while (length <= 8 && (first & mask) === 0) {
    length += 1;
    mask >>= 1;
  }
  if (length > 8 || at + length > end) return null;

  let value = keepMarker ? first : first & (mask - 1);
  let unknown = !keepMarker && (first & (mask - 1)) === mask - 1;
  for (let i = 1; i < length; i++) {
    value = value * 256 + bytes[at + i];
    if (bytes[at + i] !== 0xff) unknown = false;
  }
  return { value, length, unknown };
}

function ebmlReadElement(bytes, at, end) {
  const id = ebmlVint(bytes, at, end, true);
  if (!id) return null;
  const size = ebmlVint(bytes, at + id.length, end);
  if (!size) return null;
  const start = at + id.length + size.length;
  const stop = size.unknown ? end : Math.min(end, start + size.value);
  return { id: id.value, start, end: stop, next: stop, unknown: size.unknown };
}

function ebmlChildren(bytes, start, end) {
  const list = [];
  let at = start;
  while (at < end) {
    const element = ebmlReadElement(bytes, at, end);
    if (!element || element.next <= at) break;
    list.push(element);
    at = element.next;
  }
  return list;
}

function ebmlUint(bytes, element) {
  let value = 0;
  for (let at = element.start; at < element.end; at++) value = value * 256 + bytes[at];
  return value;
}

function ebmlString(bytes, element) {
  return new TextDecoder().decode(bytes.subarray(element.start, element.end)).replace(/\0+$/, '');
}

// A block's frames: lacing packs several into one block, so this answers a
// list.  `keyOverride` is set for BlockGroup blocks, whose keyframe flag lives
// in the group rather than in the block.
function readBlockFrames(bytes, block, keyOverride) {
  const track = ebmlVint(bytes, block.start, block.end);
  if (!track) return null;
  const at = block.start + track.length;
  if (at + 3 > block.end) return null;
  const raw = (bytes[at] << 8) | bytes[at + 1];
  const flags = bytes[at + 2];
  const key = keyOverride ?? (flags & 0x80) !== 0;
  const relative = raw > 0x7fff ? raw - 0x10000 : raw;
  const lacing = (flags >> 1) & 0x03;
  let cursor = at + 3;
  const frames = [];

  if (lacing === 0) {
    frames.push(bytes.subarray(cursor, block.end));
  } else {
    if (cursor >= block.end) return null;
    const count = bytes[cursor] + 1;
    cursor += 1;
    const sizes = [];

    if (lacing === 2) {                       // fixed: every frame the same
      const each = Math.floor((block.end - cursor) / count);
      for (let i = 0; i < count; i++) sizes.push(each);
    } else if (lacing === 1) {                // Xiph: 255 continues a size
      for (let i = 0; i < count - 1; i++) {
        let size = 0;
        for (;;) {
          if (cursor >= block.end) return null;
          const value = bytes[cursor];
          cursor += 1;
          size += value;
          if (value !== 255) break;
        }
        sizes.push(size);
      }
    } else {                                 // EBML: the first size, then signed deltas
      for (let i = 0; i < count - 1; i++) {
        const size = ebmlVint(bytes, cursor, block.end);
        if (!size) return null;
        cursor += size.length;
        if (i === 0) {
          sizes.push(size.value);
        } else {
          const bias = 2 ** (7 * size.length - 1) - 1;
          sizes.push(sizes[i - 1] + size.value - bias);
        }
      }
    }
    if (lacing !== 2) sizes.push(block.end - cursor - sizes.reduce((sum, size) => sum + size, 0));
    for (const size of sizes) {
      frames.push(bytes.subarray(cursor, cursor + size));
      cursor += size;
    }
  }

  return { track: track.value, relative, key, frames };
}

function demuxWebm(bytes) {
  const header = ebmlReadElement(bytes, 0, bytes.length);
  if (!header || header.id !== EBML_HEADER) throw new Error('not a WebM file');
  const segment = ebmlChildren(bytes, header.next, bytes.length).find((el) => el.id === EBML_SEGMENT);
  if (!segment) throw new Error('not a WebM file');

  let timestampScale = 1000000;
  const tracks = [];
  const blocks = [];

  let at = segment.start;
  while (at < segment.end) {
    const element = ebmlReadElement(bytes, at, segment.end);
    if (!element || element.next <= at) break;

    if (element.id === EBML_INFO) {
      for (const info of ebmlChildren(bytes, element.start, element.end)) {
        if (info.id === EBML_TIMESCALE) timestampScale = ebmlUint(bytes, info);
      }
    } else if (element.id === EBML_TRACKS) {
      for (const entry of ebmlChildren(bytes, element.start, element.end)) {
        if (entry.id !== EBML_TRACK_ENTRY) continue;
        const track = { number: 0, type: 0, codec: '', private: null, width: 0, height: 0, defaultDuration: 0 };
        for (const field of ebmlChildren(bytes, entry.start, entry.end)) {
          if (field.id === EBML_TRACK_NUMBER) track.number = ebmlUint(bytes, field);
          else if (field.id === EBML_TRACK_TYPE) track.type = ebmlUint(bytes, field);
          else if (field.id === EBML_CODEC_ID) track.codec = ebmlString(bytes, field);
          else if (field.id === EBML_CODEC_PRIVATE) track.private = bytes.subarray(field.start, field.end);
          else if (field.id === 0x23e383) track.defaultDuration = ebmlUint(bytes, field);   // ns
          else if (field.id === EBML_VIDEO) {
            for (const v of ebmlChildren(bytes, field.start, field.end)) {
              if (v.id === EBML_PIXEL_WIDTH) track.width = ebmlUint(bytes, v);
              else if (v.id === EBML_PIXEL_HEIGHT) track.height = ebmlUint(bytes, v);
            }
          }
        }
        tracks.push(track);
      }
    } else if (element.id === EBML_CLUSTER) {
      let clusterTime = 0;
      let stop = element.end;
      let inner = element.start;
      let resume = element.next;
      while (inner < stop) {
        const child = ebmlReadElement(bytes, inner, stop);
        if (!child) break;
        // An unknown-size cluster ends where the next one begins.
        if (element.unknown && child.id === EBML_CLUSTER) {
          stop = inner;
          resume = inner;
          break;
        }
        if (child.id === EBML_CLUSTER_TIME) clusterTime = ebmlUint(bytes, child);
        else if (child.id === EBML_SIMPLE_BLOCK) {
          const block = readBlockFrames(bytes, child);
          if (block) {
            const base = (clusterTime + block.relative) * timestampScale / 1000;
            block.frames.forEach((data, i) => blocks.push({ track: block.track, time: base, index: i, key: block.key, data }));
          }
        } else if (child.id === 0xa0) {
          // A BlockGroup carries the same block, but the keyframe flag lives in
          // the group instead: a block with no ReferenceBlock is a keyframe.
          // MediaRecorder writes WebM this way, so a PepperStitch export that
          // is stitched again arrives here.
          let blockElement = null;
          let referenced = false;
          for (const part of ebmlChildren(bytes, child.start, child.end)) {
            if (part.id === 0xa1) blockElement = part;
            if (part.id === 0xfb) referenced = true;
          }
          if (blockElement) {
            const block = readBlockFrames(bytes, blockElement, !referenced);
            if (block) {
              const base = (clusterTime + block.relative) * timestampScale / 1000;
              block.frames.forEach((data, i) => blocks.push({ track: block.track, time: base, index: i, key: block.key, data }));
            }
          }
        }
        inner = child.next;
      }
      at = resume;
      continue;
    }
    at = element.next;
  }

  const track = tracks.find((candidate) => candidate.type === 1);
  if (!track) throw new Error('the video has no picture track');

  const codecs = {
    V_VP8: { codec: 'vp8' },
    V_VP9: { codec: 'vp09.00.10.08' },
    V_AV1: { codec: 'av01.0.04M.08', description: track.private },
  };
  const known = codecs[track.codec];
  if (!known) throw new Error(`the video codec ${track.codec} is not supported`);

  // Frames inside one laced block share its time, so they are spread by the
  // track's default frame duration; a block without one keeps the time.
  const frameDuration = Math.round(track.defaultDuration / 1000);
  const samples = blocks
    .filter((block) => block.track === track.number)
    .map((block, index, list) => {
      const next = list[index + 1];
      const later = next && next.time > block.time ? next.time - block.time : frameDuration;
      return {
        data: block.data,
        timestamp: Math.round(block.time + block.index * frameDuration),
        duration: Math.round(later),
        key: block.key,
      };
    });

  const last = samples.length ? samples[samples.length - 1] : null;
  return {
    codec: known.codec,
    description: known.description || null,
    width: track.width,
    height: track.height,
    duration: last ? (last.timestamp + last.duration) / 1e6 : 0,
    samples,
  };
}

function demuxVideo(bytes) {
  if (bytes.length > 4 && byteU32(bytes, 0) === EBML_HEADER) return demuxWebm(bytes);
  return demuxMp4(bytes);
}

// ---------------------------------------------------------------------------
//  WebM output
// ---------------------------------------------------------------------------

function ebmlIdBytes(id) {
  const parts = [];
  let value = id;
  while (value > 0) {
    parts.unshift(value & 0xff);
    value = Math.floor(value / 256);
  }
  return Uint8Array.from(parts);
}

function ebmlSize(value) {
  let length = 1;
  while (length < 8 && value >= 2 ** (7 * length) - 1) length += 1;
  const bytes = new Uint8Array(length);
  let rest = value;
  for (let i = length - 1; i >= 0; i--) {
    bytes[i] = rest & 0xff;
    rest = Math.floor(rest / 256);
  }
  bytes[0] |= 1 << (8 - length);
  return bytes;
}

function ebmlElement(id, payload) {
  const data = Array.isArray(payload) ? concatBytes(payload)
    : typeof payload === 'string' ? new TextEncoder().encode(payload)
      : payload;
  return concatBytes([ebmlIdBytes(id), ebmlSize(data.length), data]);
}

function ebmlUintElement(id, value) {
  const parts = [];
  let rest = value;
  do {
    parts.unshift(rest & 0xff);
    rest = Math.floor(rest / 256);
  } while (rest > 0);
  return ebmlElement(id, Uint8Array.from(parts));
}

function ebmlFloatElement(id, value) {
  const buffer = new ArrayBuffer(8);
  new DataView(buffer).setFloat64(0, value);
  return ebmlElement(id, new Uint8Array(buffer));
}

// The OpusHead a WebM's Opus track carries: version 1, stereo, the encoder's
// 312-sample pre-skip, 48 kHz.
function opusHead(channels) {
  const head = new Uint8Array(19);
  head.set(new TextEncoder().encode('OpusHead'), 0);
  head[8] = 1;
  head[9] = channels;
  head[10] = 0x38;
  head[11] = 0x01;
  head[12] = 0x80;
  head[13] = 0xbb;
  return head;
}

function simpleBlock(track, relative, key, data) {
  const head = new Uint8Array(4);
  head[0] = 0x80 | track;
  head[1] = (relative >> 8) & 0xff;
  head[2] = relative & 0xff;
  head[3] = key ? 0x80 : 0x00;
  return concatBytes([head, data]);
}

// Collects encoded chunks from both encoders and writes one WebM file once
// everything is known, because EBML sizes are easier to get right in memory
// than by patching a stream.
function createWebmMuxer(width, height) {
  const videoChunks = [];
  const audioChunks = [];
  let audioChannels = 0;

  const copy = (chunk) => {
    const data = new Uint8Array(chunk.byteLength);
    chunk.copyTo(data);
    return data;
  };

  return {
    video(chunk) {
      videoChunks.push({ track: 1, time: chunk.timestamp, key: chunk.type === 'key', data: copy(chunk) });
    },
    audio(chunk, channels) {
      audioChannels = channels;
      audioChunks.push({ track: 2, time: chunk.timestamp, key: true, data: copy(chunk) });
    },
    finish(duration) {
      const header = ebmlElement(EBML_HEADER, [
        ebmlUintElement(0x4286, 1),        // EBMLVersion
        ebmlUintElement(0x42f7, 1),        // EBMLReadVersion
        ebmlUintElement(0x42f2, 4),        // EBMLMaxIDLength
        ebmlUintElement(0x42f3, 8),        // EBMLMaxSizeLength
        ebmlElement(0x4282, 'webm'),       // DocType
        ebmlUintElement(0x4287, 4),        // DocTypeVersion
        ebmlUintElement(0x4285, 2),        // DocTypeReadVersion
      ]);

      const info = ebmlElement(EBML_INFO, [
        ebmlUintElement(EBML_TIMESCALE, 1000000),
        ebmlElement(0x4d80, 'PepperStitch'),
        ebmlElement(0x5741, 'PepperStitch'),
        ebmlFloatElement(0x4489, Math.round(duration * 1000)),
      ]);

      const trackEntries = [
        ebmlElement(EBML_TRACK_ENTRY, [
          ebmlUintElement(EBML_TRACK_NUMBER, 1),
          ebmlUintElement(0x73c5, 1),      // TrackUID
          ebmlUintElement(EBML_TRACK_TYPE, 1),
          ebmlUintElement(0x9c, 0),        // FlagLacing
          ebmlElement(EBML_CODEC_ID, 'V_VP9'),
          ebmlUintElement(0x23e383, Math.round(1e9 / FAST_FPS)),   // DefaultDuration
          ebmlElement(EBML_VIDEO, [
            ebmlUintElement(EBML_PIXEL_WIDTH, width),
            ebmlUintElement(EBML_PIXEL_HEIGHT, height),
          ]),
        ]),
      ];
      if (audioChunks.length) {
        trackEntries.push(ebmlElement(EBML_TRACK_ENTRY, [
          ebmlUintElement(EBML_TRACK_NUMBER, 2),
          ebmlUintElement(0x73c5, 2),
          ebmlUintElement(EBML_TRACK_TYPE, 2),
          ebmlUintElement(0x9c, 0),
          ebmlElement(EBML_CODEC_ID, 'A_OPUS'),
          ebmlElement(EBML_CODEC_PRIVATE, opusHead(audioChannels || 2)),
          ebmlUintElement(0x56aa, 6500000),    // CodecDelay, the pre-skip
          ebmlUintElement(0x56bb, 80000000),   // SeekPreRoll
        ]));
      }

      const blocks = videoChunks.concat(audioChunks).sort((a, b) => a.time - b.time || a.track - b.track);

      const clusters = [];
      let cluster = null;
      for (const block of blocks) {
        const ms = Math.round(block.time / 1000);
        // A cluster opens on a video keyframe, and is cut when it would run
        // past what a 16-bit block timestamp can say.
        if (!cluster || (block.track === 1 && block.key) || ms - cluster.time > 30000) {
          cluster = { time: ms, blocks: [] };
          clusters.push(cluster);
        }
        cluster.blocks.push({ ...block, ms });
      }

      const clusterElements = clusters.map((item) => ebmlElement(EBML_CLUSTER, [
        ebmlUintElement(EBML_CLUSTER_TIME, item.time),
        ...item.blocks.map((block) => ebmlElement(
          EBML_SIMPLE_BLOCK,
          simpleBlock(block.track, block.ms - item.time, block.key, block.data),
        )),
      ]));

      // A Cues index lets a player seek without scanning: each cluster's
      // position is counted from the first byte of the Segment's data.
      const tracksElement = ebmlElement(EBML_TRACKS, trackEntries);
      let position = info.length + tracksElement.length;
      const cuePoints = [];
      clusters.forEach((item, index) => {
        cuePoints.push(ebmlElement(0xbb, [
          ebmlUintElement(0xb3, item.time),          // CueTime
          ebmlElement(0xb7, [                       // CueTrackPositions
            ebmlUintElement(0xf7, 1),                // CueTrack
            ebmlUintElement(0xf1, position),         // CueClusterPosition
          ]),
        ]));
        position += clusterElements[index].length;
      });

      const segment = ebmlElement(EBML_SEGMENT, [
        info,
        tracksElement,
        ...clusterElements,
        ebmlElement(0x1c53bb6b, cuePoints),
      ]);

      return new Blob([header, segment], { type: 'video/webm' });
    },
  };
}

// ---------------------------------------------------------------------------
//  The frame loop
//
//  One decoder per video cell runs ahead of the frame being drawn and keeps a
//  small queue of decoded frames; the composition is drawn at FAST_FPS onto
//  one canvas, encoded, and every frame is closed as soon as it is done with.
// ---------------------------------------------------------------------------

// A stall in the media pipeline must not leave the export waiting for ever:
// every await that depends on a decoder or an encoder is bounded.
function withTimeout(promise, ms, message) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(message)), ms)),
  ]);
}

function startClipDecoder(track) {
  const state = {
    frames: [],
    next: Math.max(0, track.samples.findIndex((sample) => sample.key)),
    ended: false,
    error: null,
    wake: null,
  };
  const wake = () => {
    const resolve = state.wake;
    state.wake = null;
    if (resolve) resolve();
  };
  state.decoder = new VideoDecoder({
    output: (frame) => {
      state.frames.push(frame);
      wake();
    },
    error: (error) => {
      state.error = error;
      wake();
    },
  });
  state.decoder.configure({ codec: track.codec, description: track.description || undefined });
  return state;
}

function feedClip(state, track) {
  while (state.next < track.samples.length && state.decoder.decodeQueueSize < 6) {
    const sample = track.samples[state.next];
    state.next += 1;
    state.decoder.decode(new EncodedVideoChunk({
      type: sample.key ? 'key' : 'delta',
      timestamp: sample.timestamp,
      duration: sample.duration,
      data: sample.data,
    }));
  }
}

// Decodes until the queue holds a frame after `time` (microseconds), so the
// frame on show at `time` is known to be the latest one before it.  A decoder
// that stops producing frames would otherwise be waited on for ever: the
// deadline resets whenever a frame arrives, so only silence trips it.
async function decodeUpTo(state, track, time) {
  let lastProgress = performance.now();
  let seen = state.frames.length;
  for (;;) {
    if (state.error) throw state.error;
    if (state.frames.length !== seen) {
      seen = state.frames.length;
      lastProgress = performance.now();
    }
    if (performance.now() - lastProgress > 20000) throw new Error('a video stopped decoding');

    const last = state.frames[state.frames.length - 1];
    if (last && last.timestamp > time) return;
    if (state.ended) return;

    feedClip(state, track);
    if (state.next >= track.samples.length && state.decoder.decodeQueueSize === 0) {
      await withTimeout(state.decoder.flush(), 10000, 'a video stopped decoding');
      state.ended = true;
      continue;
    }
    await new Promise((resolve) => {
      state.wake = resolve;
      setTimeout(resolve, 50);
    });
  }
}

// The frame on show at `time`: the last one that starts at or before it.  Older
// frames are closed here; the current one is kept for the next frame.
function frameAtTime(state, time) {
  while (state.frames.length > 1 && state.frames[1].timestamp <= time) {
    state.frames.shift().close();
  }
  return state.frames[0] || null;
}

function releaseClip(state) {
  for (const frame of state.frames) frame.close();
  state.frames.length = 0;
  try {
    state.decoder.close();
  } catch {
    /* already closed */
  }
}

async function exportWebmFast(layout) {
  const config = {
    codec: 'vp09.00.10.08',
    width: layout.width,
    height: layout.height,
    bitrate: videoBitrate(layout),
    framerate: FAST_FPS,
  };
  const support = await VideoEncoder.isConfigSupported(config).catch(() => null);
  if (!support || !support.supported) return false;

  // Every video cell has to be demuxable and decodable before any of this
  // starts; otherwise the caller falls back to recording.  One demux per
  // source, however many cells show it: the bytes are read once and every
  // decoder shares the samples.
  const tracks = new Map();
  for (const cell of layout.cells) {
    if (!cell.source || !cell.source.video || tracks.has(cell.source.id)) continue;
    const bytes = new Uint8Array(await cell.source.blob.arrayBuffer());
    let track;
    try {
      track = demuxVideo(bytes);
    } catch {
      return false;
    }
    const decodeSupport = await VideoDecoder.isConfigSupported({
      codec: track.codec,
      description: track.description || undefined,
    }).catch(() => null);
    if (!decodeSupport || !decodeSupport.supported) return false;
    tracks.set(cell.source.id, track);
  }

  const clips = [];
  for (const cell of layout.cells) {
    if (!cell.source || !cell.source.video) continue;
    clips.push({ cell, track: tracks.get(cell.source.id) });
  }
  if (!clips.length) return false;

  setBusy(true, 'Encoding the video...');
  els.exportButton.disabled = true;

  const decoders = [];
  const stills = [];
  try {
    const canvas = document.createElement('canvas');
    canvas.width = layout.width;
    canvas.height = layout.height;
    const ctx = canvas.getContext('2d');
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';

    const durations = clips.map((clip) => clip.track.duration || 0);
    // "Use shortest video" trims the export to the shortest clip, when every
    // clip's length is known; otherwise the longest one decides.
    const allKnown = durations.length > 0 && durations.every((value) => value > 0);
    const duration = state.useShortest && allKnown
      ? Math.min(...durations)
      : Math.max(...durations);
    const totalFrames = Math.max(1, Math.ceil(duration * FAST_FPS));

    for (const cell of layout.cells) {
      if (!cell.source || cell.source.video) continue;
      const bitmap = await fullBitmap(cell.source);
      stills.push(bitmap);
    }

    for (const clip of clips) {
      clip.state = startClipDecoder(clip.track);
      decoders.push(clip.state);
    }

    const muxer = createWebmMuxer(layout.width, layout.height);
    let encoderError = null;
    const encoder = new VideoEncoder({
      output: (chunk) => muxer.video(chunk),
      error: (error) => { encoderError = error; },
    });
    encoder.configure(config);

    const drawables = new Map();
    for (let index = 0; index < totalFrames; index++) {
      if (encoderError) throw encoderError;
      const time = Math.round((index * 1e6) / FAST_FPS);

      drawables.clear();
      for (const clip of clips) {
        await decodeUpTo(clip.state, clip.track, time);
        const frame = frameAtTime(clip.state, time);
        if (frame) drawables.set(clip.cell.item.id, uprightFrame(clip, frame));
      }
      let stillIndex = 0;
      for (const cell of layout.cells) {
        if (!cell.source || cell.source.video) continue;
        drawables.set(cell.item.id, stills[stillIndex]);
        stillIndex += 1;
      }

      paintFastFrame(ctx, layout, drawables);
      const frame = new VideoFrame(canvas, { timestamp: time, duration: Math.round(1e6 / FAST_FPS) });
      encoder.encode(frame, { keyFrame: index % (FAST_FPS * 5) === 0 });
      frame.close();

      let waited = 0;
      while (encoder.encodeQueueSize > 8) {
        if (encoderError) throw encoderError;
        await new Promise((resolve) => setTimeout(resolve, 5));
        waited += 5;
        if (waited > 30000) throw new Error('the video encoder stopped responding');
      }

      if (index % 5 === 0) {
        setBusyText(`Encoding ${Math.min(100, Math.round((index / totalFrames) * 100))}%...`);
      }
    }

    await withTimeout(encoder.flush(), 120000, 'the video encoder stopped responding');
    encoder.close();

    // The sound: the browser's own decoders read the clips (decodeAudioData),
    // an OfflineAudioContext mixes them, and Opus encodes the mix.
    const sampleRate = 48000;
    const audioFrames = Math.ceil(duration * sampleRate);
    if (state.keepAudio && audioFrames > 0) {
      const offline = new OfflineAudioContext(2, audioFrames, sampleRate);
      let anySound = false;
      // Decoded once per source, like the track itself.
      const sounds = new Map();
      for (const clip of clips) {
        const id = clip.cell.source.id;
        if (!sounds.has(id)) {
          let buffer = null;
          try {
            const bytes = await clip.cell.source.blob.arrayBuffer();
            buffer = await withTimeout(offline.decodeAudioData(bytes), 30000, 'the sound could not be read');
          } catch {
            /* a clip without sound */
          }
          sounds.set(id, buffer);
        }
        const buffer = sounds.get(id);
        if (!buffer) continue;
        const node = offline.createBufferSource();
        node.buffer = buffer;
        node.connect(offline.destination);
        node.start(0);
        anySound = true;
      }
      if (anySound) {
        setBusyText('Encoding the sound...');
        const mixed = await withTimeout(offline.startRendering(), 60000, 'the sound could not be mixed');
        await encodeOpus(mixed, muxer);
      }
    }

    const blob = muxer.finish(duration);
    if (!blob.size) throw new Error('the video could not be encoded');
    await saveFastExport(blob, 'webm', layout);
    return true;
  } finally {
    for (const state of decoders) releaseClip(state);
    for (const bitmap of stills) bitmap.close();
    setBusy(false);
    updateExportState(layout);
  }
}

// A decoded frame as the preview would show it.  The cell was sized from what
// <video> displayed - after whatever turning and pixel aspect ratio it applied -
// while a VideoFrame is the stored picture: coded size, no rotation.  So the
// export follows the preview rather than the raw matrix: when the shown size
// has the other orientation than the frame, the preview was turned, and the
// track's matrix says which way.  Either way the frame is stretched to the
// shown size, which is what corrects a non-square pixel aspect.
function uprightFrame(clip, frame) {
  const width = clip.cell.source.width;
  const height = clip.cell.source.height;
  const frameWidth = frame.displayWidth;
  const frameHeight = frame.displayHeight;

  const turned = (width > height) !== (frameWidth > frameHeight);
  const rotation = turned ? ((clip.track.rotation || 90) === 270 ? 270 : 90) : 0;

  if (!rotation && frameWidth === width && frameHeight === height) return frame;

  if (!clip.canvas) clip.canvas = document.createElement('canvas');
  const canvas = clip.canvas;
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  ctx.save();
  ctx.clearRect(0, 0, width, height);
  if (rotation === 90) {
    ctx.translate(width, 0);
    ctx.rotate(Math.PI / 2);
  } else if (rotation === 180) {
    ctx.translate(width, height);
    ctx.rotate(Math.PI);
  } else if (rotation === 270) {
    ctx.translate(0, height);
    ctx.rotate(-Math.PI / 2);
  }
  // When turned, the frame's width lands on the canvas height.
  const turned90 = rotation === 90 || rotation === 270;
  ctx.drawImage(frame, 0, 0, turned90 ? height : width, turned90 ? width : height);
  ctx.restore();
  return canvas;
}

// The same painting as the still export, with live frames instead of bitmaps.
function paintFastFrame(ctx, layout, drawables) {
  ctx.clearRect(0, 0, layout.width, layout.height);
  ctx.fillStyle = state.backdrop;
  ctx.fillRect(0, 0, layout.width, layout.height);
  paintBackground(ctx, layout, 1, true);
  for (const cell of layout.cells) {
    paintRing(ctx, cell, layout.border);
    const drawable = drawables.get(cell.item.id);
    if (drawable) paintPicture(ctx, cell, drawable);
  }
}

async function encodeOpus(buffer, muxer) {
  const channels = Math.min(2, buffer.numberOfChannels);
  const left = buffer.getChannelData(0);
  const right = channels > 1 ? buffer.getChannelData(1) : left;
  const total = buffer.length;

  let encoderError = null;
  const encoder = new AudioEncoder({
    output: (chunk) => muxer.audio(chunk, channels),
    error: (error) => { encoderError = error; },
  });
  encoder.configure({ codec: 'opus', sampleRate: 48000, numberOfChannels: channels, bitrate: 128000 });

  const block = 960;   // 20 ms, one Opus frame
  for (let at = 0; at < total; at += block) {
    if (encoderError) throw encoderError;
    const count = Math.min(block, total - at);
    const data = new Float32Array(count * channels);
    data.set(left.subarray(at, at + count), 0);
    if (channels > 1) data.set(right.subarray(at, at + count), count);
    const audio = new AudioData({
      format: 'f32-planar',
      sampleRate: 48000,
      numberOfFrames: count,
      numberOfChannels: channels,
      timestamp: Math.round((at / 48000) * 1e6),
      data,
    });
    encoder.encode(audio);
    audio.close();
    let waited = 0;
    while (encoder.encodeQueueSize > 8) {
      if (encoderError) throw encoderError;
      await new Promise((resolve) => setTimeout(resolve, 5));
      waited += 5;
      if (waited > 30000) throw new Error('the sound encoder stopped responding');
    }
  }
  await withTimeout(encoder.flush(), 60000, 'the sound encoder stopped responding');
  encoder.close();
}

async function saveFastExport(blob, extension, layout) {
  const name = exportFileName(extension);

  if (!host.available) {
    downloadBlob(blob, name);
    advanceExportCount();
    toast(`Exported ${name} (${formatBytes(blob.size)}) to your downloads.`);
    return;
  }

  setBusyText('Saving...');
  const response = await fetch(
    `https://save.local/save?ext=${encodeURIComponent(extension)}&name=${encodeURIComponent(name)}`,
    { method: 'POST', body: blob },
  );
  const result = await response.json();

  if (result.cancelled) return;
  if (!result.ok) throw new Error(result.error || 'the file could not be saved');

  advanceExportCount();
  const savedName = String(result.path).split(/[\\/]/).pop();
  toast(`Saved ${savedName} \u00b7 ${formatBytes(blob.size)}`, 'info', {
    label: 'Show in folder',
    run: () => host.command('/reveal?path=' + encodeURIComponent(result.path)),
  });
}
