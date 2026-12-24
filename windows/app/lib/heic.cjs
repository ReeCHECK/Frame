'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');

const u16 = n => {const b=Buffer.alloc(2); b.writeUInt16BE(n); return b};
const u32 = n => {const b=Buffer.alloc(4); b.writeUInt32BE(n>>>0); return b};
function box(type,...parts) {
  const data = Buffer.concat(parts);
  return Buffer.concat([u32(data.length+8),Buffer.from(type),data]);
}
const full = (type,...parts) => box(type,u32(0),...parts);

// Only parse the single-track, one-sample MP4 generated below.
function child(data,type,start=0) {
  for(let i=start;i+8<=data.length;) {
    const n=data.readUInt32BE(i);
    if(n<8 || i+n>data.length) break;
    if(data.toString('ascii',i+4,i+8)===type) return data.subarray(i+8,i+n);
    i+=n;
  }
  throw Error('HEVC 数据不完整 · '+type);
}
function still(mp4,w,h,W,H) {
  const table=['moov','trak','mdia','minf','stbl'].reduce((b,k)=>child(b,k),mp4);
  const config=child(child(child(table,'stsd'),'hvc1',8),'hvcC',78);
  const sample=child(mp4,'mdat');
  if(!sample.length || config.length<23 || child(table,'stsz').readUInt32BE(8)!==1)
    throw Error('HEVC 单帧编码失败。');
  const props=[
    box('hvcC',config),
    full('ispe',u32(W),u32(H)),
    full('pixi',Buffer.from([3,8,8,8])),
    box('colr',Buffer.from('nclx'),u16(1),u16(13),u16(1),Buffer.from([0]))
  ];
  const associations=[0x81,2,3,4];
  if(W!==w || H!==h) {
    props.push(box('clap',u32(w),u32(1),u32(h),u32(1),u32(w-W),u32(2),u32(h-H),u32(2)));
    associations.push(0x85);
  }
  const ftyp=box('ftyp',Buffer.from('heic'),u32(0),Buffer.from('mif1heic'));
  const meta=offset=>full('meta',
    full('hdlr',u32(0),Buffer.from('pict'),Buffer.alloc(13)),
    full('pitm',u16(1)),
    full('iloc',u16(0x4400),u16(1),u16(1),u16(0),u16(1),u32(offset),u32(sample.length)),
    full('iinf',u16(1),box('infe',u32(2<<24),u16(1),u16(0),Buffer.from('hvc1\0'))),
    box('iprp',box('ipco',...props),full('ipma',u32(1),u16(1),Buffer.from([associations.length,...associations]))));
  return Buffer.concat([ftyp,meta(ftyp.length+meta(0).length+8),box('mdat',sample)]);
}
module.exports=async function encode(temp,png,w,h,q,run) {
  const input=path.join(temp,'source.png'),movie=path.join(temp,'still.mp4'),out=path.join(temp,'image.heic');
  const pad=n=>Math.max(64,Math.ceil(n/2)*2), W=pad(w),H=pad(h);
  await fs.writeFile(input,png);
  await run(['-i',input,'-frames:v','1','-vf',
    'format=rgb24,pad='+W+':'+H+':0:0:white,scale=out_color_matrix=bt709:out_range=tv,format=yuv420p',
    '-c:v','libx265','-tag:v','hvc1','-preset','medium','-crf',String(Math.round(36-q*.26)),
    '-x265-params','pools=2:frame-threads=1:log-level=error:info=0:colorprim=1:transfer=13:colormatrix=1',movie]);
  await fs.writeFile(out,still(await fs.readFile(movie),w,h,W,H));
  return out;
};
