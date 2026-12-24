'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const {createHash} = require('node:crypto');
const {promisify} = require('node:util');
const deflate = promisify(require('node:zlib').deflate);
const MB = 1024 * 1024;
const isSequence = tool => tool === 'png-svga' || tool === 'png-pag';
const isPNG = name => path.extname(name).toLowerCase() === '.png' && !path.basename(name).startsWith('.');
const sortNames = new Intl.Collator('en', {numeric: true, sensitivity: 'base'});

async function collectSequences(paths) {
  const groups = [], files = [];
  for (const input of new Set(paths)) {
    if (typeof input !== 'string' || !path.isAbsolute(input)) continue;
    const stat = await fs.stat(input).catch(() => null);
    if (stat?.isDirectory()) {
      const frames = [];
      for await (const item of await fs.opendir(input)) {
        if (item.isFile() && isPNG(item.name)) frames.push(path.join(input, item.name));
        if (frames.length > 3000) break;
      }
      groups.push({source: input, name: path.basename(input) || 'PNG 序列', frames});
    } else if (isPNG(input)) {
      files.push(input);
    }
  }
  if (files.length) groups.push({
    source: path.dirname(files[0]),
    name: path.basename(path.dirname(files[0])) || 'PNG 序列',
    frames: files
  });
  return groups;
}

async function readPNG(file) {
  const stat = await fs.stat(file);
  if (!stat.isFile() || stat.size < 33 || stat.size > 64 * MB) {
    throw Error(path.basename(file) + ' 为空或超过单帧 64 MB 上限。');
  }
  const png = await fs.readFile(file);
  if (png.length < 33 || png.length > 64 * MB ||
      png.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a' ||
      png.readUInt32BE(8) !== 13 || png.toString('ascii', 12, 16) !== 'IHDR') {
    throw Error(path.basename(file) + ' 不是有效的 PNG。');
  }
  return png;
}

function inspectFrame(png, file) {
  const width = png.readUInt32BE(16), height = png.readUInt32BE(20);
  if (!width || !height || width > 4096 || height > 4096) {
    throw Error('PNG 尺寸须在 1–4096 像素之间：' + path.basename(file));
  }
  let hasImageData = false;
  for (let offset = 8; offset + 12 <= png.length;) {
    const size = png.readUInt32BE(offset);
    const type = png.toString('ascii', offset + 4, offset + 8);
    offset += 12 + size;
    if (offset > png.length) break;
    if (type === 'acTL') throw Error('请使用静态 PNG 帧：' + path.basename(file));
    if (type === 'IDAT') hasImageData = true;
    if (type === 'IEND' && size === 0 && hasImageData) return {width, height};
  }
  throw Error('PNG 数据不完整：' + path.basename(file));
}

async function inspectSequence(frames, fps) {
  if (!frames.length || frames.length > 3000) throw Error('每组需要 1–3000 张静态 PNG。');
  frames.sort((a, b) => sortNames.compare(path.basename(a), path.basename(b)) || (a < b ? -1 : a > b ? 1 : 0));
  let dimensions, bytes = 0;
  for (const file of frames) {
    const png = await readPNG(file);
    const frame = inspectFrame(png, file);
    dimensions ??= frame;
    if (frame.width !== dimensions.width || frame.height !== dimensions.height) {
      throw Error('序列帧尺寸必须一致：' + path.basename(file));
    }
    bytes += png.length;
    if (bytes > 512 * MB) throw Error('每组 PNG 总体积不能超过 512 MB。');
  }
  if (dimensions.width * dimensions.height * frames.length > 1e9) {
    throw Error('序列总像素量过大，请减少帧数或缩小尺寸。');
  }
  return {bytes, info: {...dimensions, frames: frames.length, fps, duration: frames.length / fps}};
}

async function stageSequence(frames, info, directory, check, progress) {
  let bytes = 0;
  for (let index = 0; index < frames.length; index++) {
    check();
    const png = await readPNG(frames[index]);
    const {width, height} = inspectFrame(png, frames[index]);
    if (width !== info.width || height !== info.height) throw Error('源帧尺寸已变更，请重新添加序列。');
    bytes += png.length;
    if (bytes > 512 * MB) throw Error('每组 PNG 总体积不能超过 512 MB。');
    await fs.writeFile(framePath(directory, index), png);
    progress(index + 1);
  }
}

function framePath(directory, index) {
  return path.join(directory, String(index).padStart(6, '0') + '.png');
}

function varint(value) {
  const bytes = [];
  while (value > 127) {
    bytes.push((value % 128) | 128);
    value = Math.floor(value / 128);
  }
  bytes.push(value);
  return Buffer.from(bytes);
}
const integer = (field, value) => Buffer.concat([varint(field * 8), varint(value)]);
const message = (field, data) => Buffer.concat([varint(field * 8 + 2), varint(data.length), data]);
function float(field, value) {
  const data = Buffer.alloc(5);
  data[0] = field * 8 + 5;
  data.writeFloatLE(value, 1);
  return data;
}

// SVGA 2.x uses a zlib-compressed MovieEntity. Each sprite has a fixed image
// key, so each distinct PNG is a sprite visible only on its matching frames.
async function encodeSVGA(directory, {width, height, fps, frames}, check) {
  const images = new Map();
  let imageBytes = 0;
  for (let index = 0; index < frames; index++) {
    check();
    const png = await fs.readFile(framePath(directory, index));
    const hash = createHash('sha256').update(png).digest('hex');
    if (!images.has(hash)) {
      imageBytes += png.length;
      if (imageBytes > 120 * MB || (images.size + 1) * frames > 1e6) {
        throw Error('SVGA 序列过大，请减少帧数或缩小图片。');
      }
      images.set(hash, {png, positions: new Set()});
    }
    images.get(hash).positions.add(index);
  }
  const params = Buffer.concat([float(1, width), float(2, height), integer(3, fps), integer(4, frames)]);
  const fields = [message(1, Buffer.from('2.0')), message(2, params)];
  const layout = Buffer.concat([float(3, width), float(4, height)]);
  const identity = Buffer.concat([float(1, 1), float(4, 1)]);
  const visible = message(2, Buffer.concat([float(1, 1), message(2, layout), message(3, identity)]));
  const hidden = message(2, float(1, 0));
  let index = 0;
  for (const {png, positions} of images.values()) {
    const key = message(1, Buffer.from('frame_' + index++));
    fields.push(message(3, Buffer.concat([key, message(2, png)])));
    fields.push(message(4, Buffer.concat([key, ...Array.from({length: frames}, (_, frame) => positions.has(frame) ? visible : hidden)])));
  }
  const result = await deflate(Buffer.concat(fields));
  if (result.length > 64 * MB) throw Error('SVGA 输出超过 64 MB，请减少帧数或缩小图片。');
  return result;
}

module.exports = {isSequence, collectSequences, inspectSequence, stageSequence, encodeSVGA};
