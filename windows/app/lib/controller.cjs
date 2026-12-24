'use strict';
const fs=require('node:fs/promises'),path=require('node:path'),os=require('node:os'),crypto=require('node:crypto'),{spawn}=require('node:child_process');
const {inspectSVGA,mediaInfo}=require('./inspect.cjs'),{videoArgs,encodePAG}=require('./pag-video.cjs');
const {isSequence, collectSequences, inspectSequence, stageSequence, encodeSVGA} = require('./png-sequence.cjs');
const defaults={quality:'balanced',pagQuality:0,gifQuality:50,audioQuality:50,gifFPS:15,gifSize:480,background:'white',pngFPS:0,pngSize:0,imageQuality:50,imageSize:0,imageFormat:'original',sequenceFPS:24};
const extensions={'svga-pag':'svga','svga-gif':'svga','pag-gif':'pag','svga-png':'svga','pag-png':'pag',mp3:'mp3','mp4-png':'mp4',image:'png','png-svga':'png','png-pag':'png','png-heic':'png'};
const imageExtensions=['jpg','jpeg','png','webp'];
function key(s,tool,info={}){if(tool==='png-heic')return tool+':'+s.imageQuality;if(isSequence(tool))return tool+':'+s.sequenceFPS+(tool==='png-pag'?':'+s.pagQuality:'');if(tool==='image'){const format=s.imageFormat==='original'?info.imageFormat:s.imageFormat;return['image',format,s.imageSize,format==='png'?'lossless':s.imageQuality].join(':');}if(tool==='svga-pag')return'pag-video:'+s.pagQuality;if(tool==='mp3')return'mp3:'+s.audioQuality;if(tool.endsWith('-gif'))return['gif',s.gifQuality,s.gifFPS,s.gifSize,s.background].join(':');return['png',s.pngFPS,s.pngSize].join(':');}
class FrameController{
 constructor({send,rendererFactory,ffmpeg,ffprobe,outputDir,settings={},persist=async()=>{},shell,dialog,window,log=()=>{}}){Object.assign(this,{send,rendererFactory,ffmpeg,ffprobe,outputDir,persist,shell,dialog,window,log});this.settings={...defaults};this.applySettings(settings);this.entries=[];this.activeTool='svga-pag';this.selectedId='';this.busy=false;this.cancelRequested=false;this.inspections=0;this.child=null;this.renderers=new Set();this.disposed=false;}
 snapshot(){if(this.disposed)return;this.send({type:'state',files:this.entries.map(({sequence, sequenceSignature, ...e}) => e),selectedId:this.selectedId,outputDir:this.outputDir,busy:this.busy,cancelRequested:this.cancelRequested,activeTool:this.activeTool,settings:{...this.settings}});}
 toast(message){this.send({type:'toast',message});}
 applySettings(body){if(Number.isInteger(body.sequenceFPS)&&body.sequenceFPS>=1&&body.sequenceFPS<=60)this.settings.sequenceFPS=body.sequenceFPS;for(const k of['pagQuality','gifQuality','audioQuality','imageQuality'])if(Number.isInteger(body[k])&&body[k]>=0&&body[k]<=100)this.settings[k]=body[k];for(const[k,values]of Object.entries({gifFPS:[5,10,12,15,20,24,25,30],gifSize:[0,240,320,480,720,1080],pngFPS:[0,1,5,10,15,24,30,60],pngSize:[0,480,720,1080,1920],imageSize:[0,640,1280,1920,2560,4096],imageFormat:['original','jpeg','webp'],background:['white','black','transparent']}))if(values.includes(body[k]))this.settings[k]=body[k];}
 async updateSettings(body){if(this.busy)return;this.applySettings(body);await this.persist({settings:this.settings,outputDir:this.outputDir});this.snapshot();}
 async renderer(){const r=await this.rendererFactory();this.renderers.add(r);return{prepare:(...a)=>r.prepare(...a),frame:(...a)=>r.frame(...a),inspectImage:(...a)=>r.inspectImage(...a),compressImage:(...a)=>r.compressImage(...a),close:()=>{this.renderers.delete(r);r.close();}};}
 async addFiles(paths, tool = this.activeTool){if(isSequence(tool)) return this.addSequences(paths, tool);const heic=tool==='png-heic';const added=[];let ignored=0;for(const source of paths.slice(0,100)){if(typeof source!=='string'||!path.isAbsolute(source)){ignored++;continue;}const ext=path.extname(source).slice(1).toLowerCase();if(!['svga','pag','mp3','mp4',...imageExtensions].includes(ext)){ignored++;continue;}if(heic&&ext!=='png'){ignored++;continue;}const tool=heic?'png-heic':imageExtensions.includes(ext)?'image':extensions[this.activeTool]===ext?this.activeTool:({svga:'svga-pag',pag:'pag-gif',mp3:'mp3',mp4:'mp4-png'}[ext]);if(this.entries.some(e=>e.source===source&&e.tool===tool))continue;if(this.entries.length>=100){ignored++;continue;}const e={id:crypto.randomUUID(),source,name:path.basename(source),tool,bytes:0,status:'loading',stage:'读取素材',progress:0,error:'',outputBytes:0,resultFrames:0,resultNote:'',resultSettingsKey:''};this.entries.push(e);added.push(e);}
  if(ignored)this.toast(`已跳过 ${ignored} 个不支持或超出上限的文件`);if(added.length){this.selectedId=added[0].id;this.activeTool=added[0].tool;}this.snapshot();
  for(const e of added){this.inspections++;try{const stat=await fs.stat(e.source),limit=e.tool.startsWith('pag-')?256*1024*1024:['mp3','mp4-png'].includes(e.tool)?2147483648:64*1024*1024;e.bytes=stat.size;if(!stat.isFile()||!stat.size||stat.size>limit)throw Error('文件为空或超出限制：SVGA 64 MB，PAG 256 MB，音视频 2 GB。');if(e.tool==='image'||e.tool==='png-heic'){const r=await this.renderer();try{const info=await r.inspectImage(await fs.readFile(e.source));if(e.tool==='png-heic'&&info.imageFormat!=='png')throw Error('请选择静态 PNG 图片。');e.info=info;}finally{r.close();}}else if(e.tool.startsWith('svga'))e.info=inspectSVGA(await fs.readFile(e.source),e.tool!=='svga-pag');else if(e.tool.startsWith('pag-')){const r=await this.renderer();try{const b=await fs.readFile(e.source);if(b.subarray(0,3).toString()!=='PAG')throw Error('不是有效的 PAG 文件。');const i=await r.prepare(b,true);if(!(i.width>0&&i.height>0&&i.width<=4096&&i.height<=4096&&i.fps>0&&i.fps<=120&&i.duration>0&&i.duration<=600))throw Error('PAG 参数超出范围。');const frames=Math.max(1,Math.round(i.duration*i.fps));e.info={...i,frames,duration:frames/i.fps};}finally{r.close();}}else e.info=mediaInfo(JSON.parse(await this.run(this.ffprobe,['-protocol_whitelist','file,pipe','-v','error','-show_format','-show_streams','-of','json',e.source],{capture:true,timeout:60000})),e.tool);e.status='ready';e.stage='等待处理';}catch(err){e.status='error';e.stage='无法读取';e.error=err.message;}finally{this.inspections--;this.snapshot();}}
  if(added.some(e=>e.id===this.selectedId))await this.select(this.selectedId);return added;
 }
 async addSequences(paths, tool) {
  const groups = await collectSequences(paths);
  const added = [];
  for (const group of groups) {
   if (this.entries.length >= 100) break;
   const sequence = group.frames;
   const sortedPaths = [...sequence].sort();
   const signature = JSON.stringify(sequence.length ? sortedPaths : [group.source]);
   if (this.entries.some(e => e.tool === tool && e.sequenceSignature === signature)) continue;
   const entry = {
    id: crypto.randomUUID(), source: group.source, name: group.name, tool,
    sequence, sequenceSignature: signature, bytes: 0, status: 'loading',
    stage: '读取 PNG 序列', progress: 0, error: '', outputBytes: 0, resultSettingsKey: ''
   };
   this.entries.push(entry);
   added.push(entry);
  }
  if (!groups.length) this.toast('请选择 PNG 文件，或选择包含 PNG 的文件夹。');
  if (added.length && this.activeTool === tool) this.selectedId = added[0].id;
  this.snapshot();
  for (const entry of added) {
   try {
    Object.assign(entry, await inspectSequence(entry.sequence, this.settings.sequenceFPS));
    entry.status = 'ready';
    entry.stage = '等待处理';
   } catch (error) {
    entry.status = 'error';
    entry.stage = '无法读取';
    entry.error = error.message;
   }
   this.snapshot();
   if (this.selectedId === entry.id) await this.select(entry.id);
  }
  return added;
 }
 async chooseInputs(folder = false) {
  const tool = this.activeTool;
  if (folder && !isSequence(tool)) return;
  const properties = folder ? ['openDirectory', 'multiSelections'] : ['openFile', 'multiSelections'];
  const filters = folder ? [] : [{
   name: tool === 'image' ? '图片' : extensions[tool].toUpperCase() + ' 文件',
   extensions: tool === 'image' ? imageExtensions : [extensions[tool]]
  }];
  const result = await this.dialog.showOpenDialog(this.window, {properties, filters});
  if (!result.canceled) await this.addFiles(result.filePaths, tool);
 }
 async select(id){const e=this.entries.find(e=>e.id===id);if(!e)return;this.selectedId=id;this.activeTool=e.tool;this.snapshot();if(!e.info){this.send({type:'clearPreview'});return;}try{if(isSequence(e.tool)||e.tool==='png-heic'){
  const png = await fs.readFile(e.tool==='png-heic'?e.source:e.sequence[0]);
  if (this.selectedId === id && png.length <= 64 * 1024 * 1024) {
   this.send({type:'sequencePreview', id, base64:png.toString('base64'), info:e.info});
  }
  return;
 }if(e.tool==='image'){const p={type:'imagePreview',id:e.id,name:e.name,base64:(await fs.readFile(e.source)).toString('base64'),info:e.info};if(e.output){try{p.resultBase64=(await fs.readFile(e.output)).toString('base64');p.resultInfo={imageFormat:e.resultImageFormat,width:e.resultWidth,height:e.resultHeight,bytes:e.outputBytes};}catch{}}if(this.selectedId===id)this.send(p);return;}if(['mp3','mp4-png'].includes(e.tool)){const payload={type:'mediaPreview',id,kind:e.tool,name:e.name,info:e.info};if(e.tool==='mp4-png'){const png=await this.run(this.ffmpeg,['-hide_banner','-protocol_whitelist','file,pipe','-loglevel','error','-ss',String(Math.min(1,e.info.duration*.3)),'-i',e.source,'-frames:v','1','-f','image2pipe','-c:v','png','pipe:1'],{capture:true,binary:true,timeout:30000});if(png.length<8*1024*1024)payload.poster=png.toString('base64');}this.send(payload);}else{const payload={type:'preview',id,kind:e.tool,name:e.name,base64:(await fs.readFile(e.source)).toString('base64')};if(e.tool.startsWith('pag-'))payload.wasm=await this.rendererFactory.wasm();if(this.selectedId===id)this.send(payload);}}catch(err){this.log('Preview: '+err.message);this.toast('预览暂时无法加载：'+err.message);}}
 async switchTool(tool){if(!extensions[tool])return;this.activeTool=tool;this.selectedId=this.entries.find(e=>e.tool===tool)?.id||'';this.snapshot();if(this.selectedId)await this.select(this.selectedId);else this.send({type:'clearPreview'});}
 exportJobs(){const jobs=this.entries.filter(e=>e.tool===this.activeTool&&(e.status==='ready'||e.status==='done'&&e.resultSettingsKey!==key(this.settings,e.tool,e.info)));if(jobs.length)return jobs;const e=this.entries.find(e=>e.id===this.selectedId&&e.tool===this.activeTool&&e.status==='done');return e?[e]:[];}
 async startAll(){return this.start(this.exportJobs().map(e=>e.id));}
 async start(ids){if(this.busy)return;const jobs=this.entries.filter(e=>ids.includes(e.id)&&e.info&&!['loading','running','queued'].includes(e.status));if(!jobs.length){this.toast('先添加待处理的文件');return{failed:0,success:0};}this.busy=true;this.cancelRequested=false;for(const e of jobs){e.status='queued';e.stage='等待处理';e.error='';e.progress=0;}this.snapshot();let success=0,failed=0;try{for(const e of jobs){if(this.cancelRequested){e.status='ready';e.stage='等待处理';continue;}e.status='running';e.stage='准备处理';this.snapshot();try{await this.convert(e);e.resultSettingsKey=key(this.settings,e.tool,e.info);e.status='done';e.stage='转换完成';e.progress=100;success++;}catch(err){e.status=this.cancelRequested?'cancelled':'error';e.stage=this.cancelRequested?'已停止':'转换失败';e.error=this.cancelRequested?'已停止，可按当前设置重新导出。':err.message;if(!this.cancelRequested)failed++;this.log(`${e.tool}: ${e.error}`);}this.snapshot();if(e.tool==='image'&&this.selectedId===e.id)await this.select(e.id);}}finally{const stopped=this.cancelRequested;this.busy=false;this.cancelRequested=false;this.snapshot();this.toast(stopped?'已停止，已导出的文件已保留':`已完成 ${success} 个文件`+(failed?`，${failed} 个失败`:'，已保存到输出文件夹'));}return{success,failed};}
 cancel(){if(!this.busy)return;this.cancelRequested=true;this.child?.kill();this.imageJobRenderer?.close();this.snapshot();}
 checkCancel(){if(this.cancelRequested||this.disposed)throw Error('已停止。');}
 async run(binary,args,{entry,capture=false,binary:raw=false,timeout=1200000,range=[5,97],duration=entry?.info?.duration||1}={}){return new Promise((resolve,reject)=>{let child,output=[],size=0,log='',progress='',settled=false,timer;const finish=(error,result)=>{if(settled)return;settled=true;clearTimeout(timer);if(this.child===child)this.child=null;if(error)reject(error);else resolve(result);};try{child=spawn(binary,args,{windowsHide:true,stdio:['ignore','pipe','pipe'],shell:false});}catch(err){finish(err);return;}if(entry)this.child=child;child.on('error',err=>finish(Error('无法启动媒体组件：'+err.message)));const decode=data=>{progress=(progress+data.toString()).slice(-8192);const matches=[...progress.matchAll(/out_time_us=(\d+)/g)];if(matches.length&&entry){const value=Number(matches.at(-1)[1])/1e6/duration;entry.progress=range[0]+Math.floor(Math.min(1,Math.max(0,value))*(range[1]-range[0]));this.snapshot();}};child.stdout.on('data',data=>{if(capture){size+=data.length;if(size>16*1024*1024){child.kill();finish(Error('媒体组件返回数据过大。'));return;}output.push(data);}else decode(data);});child.stderr.on('data',data=>{log=(log+data.toString()).slice(-10000);});timer=setTimeout(()=>{child.kill();finish(Error('处理超时，请缩短素材或降低输出尺寸。'));},timeout);child.on('close',code=>{if(entry&&(this.cancelRequested||this.disposed)){finish(Error('已停止。'));return;}if(code!==0){finish(Error('媒体处理失败：'+log.slice(-800)));return;}const buffer=Buffer.concat(output);finish(null,capture?(raw?buffer:buffer.toString('utf8')):undefined);});});}
 async ff(args,e,stage,range,duration){e.stage=stage;this.snapshot();return this.run(this.ffmpeg,['-hide_banner','-nostdin','-y','-protocol_whitelist','file,pipe','-loglevel','error','-progress','pipe:1','-nostats',...args],{entry:e,range,duration});}
 async target(stem,extension){await fs.mkdir(this.outputDir,{recursive:true});const safe=stem.replace(/[<>:"/\\|?*\x00-\x1f]/g,'_').replace(/[. ]+$/,'')||'Frame Export';for(let n=0;n<10000;n++){const name=safe+(n?` (${n})`:'')+(extension?'.'+extension:''),target=path.join(this.outputDir,name);try{await fs.access(target);}catch(err){if(err.code==='ENOENT')return target;throw err;}}throw Error('同名文件过多，请更换输出目录。');}
 async publish(source,e,stem,extension,directory=false){const target=await this.target(stem,extension);try{if(directory){await fs.cp(source,target,{recursive:true,errorOnExist:true,force:false});const files=await fs.readdir(target);e.resultFrames=files.filter(f=>f.endsWith('.png')).length;e.outputBytes=(await Promise.all(files.map(f=>fs.stat(path.join(target,f))))).reduce((n,s)=>n+s.size,0);}else{await fs.copyFile(source,target,require('node:fs').constants.COPYFILE_EXCL);e.outputBytes=(await fs.stat(target)).size;}e.output=target;}catch(err){if(err.code!=='EEXIST')await fs.rm(target,{recursive:true,force:true}).catch(()=>{});throw Error('无法保存结果，请检查输出目录权限和磁盘空间：'+err.message);}}
 async renderFrames(e,temp,fps,count,prefix=''){const r=await this.renderer(),folder=path.join(temp,'frames');await fs.mkdir(folder);try{const actual=await r.prepare(await fs.readFile(e.source),e.tool.startsWith('pag-'));if(actual.width!==e.info.width||actual.height!==e.info.height)throw Error('播放器读取的尺寸不一致。');for(let index=0;index<count;index++){this.checkCancel();const seconds=index/fps,sourceFrame=Math.min(e.info.frames-1,Math.floor(seconds*e.info.fps+(e.tool.endsWith('-png')?1e-7:0))),sampleTime=e.tool==='pag-png'?(sourceFrame+.5)/e.info.fps:seconds;const png=await r.frame(sourceFrame,Math.min(.999999,sampleTime/e.info.duration));await fs.writeFile(path.join(folder,prefix+String(index).padStart(6,'0')+'.png'),Buffer.from(png,'base64'));e.progress=5+Math.floor((index+1)/count*65);e.stage=`渲染画面 · ${index+1}/${count} 帧`;if(index%2===0||index===count-1)this.snapshot();}return folder;}finally{r.close();}}
 async convertSequence(entry, temp) {
  const fps = this.settings.sequenceFPS;
  const info = {...entry.info, fps, duration: entry.info.frames / fps};
  const folder = path.join(temp, 'frames');
  await fs.mkdir(folder);
  await stageSequence(entry.sequence, info, folder, () => this.checkCancel(), count => {
   if (count % 5 === 0 || count === info.frames) {
    entry.stage = `准备 PNG · ${count}/${info.frames} 帧`;
    entry.progress = Math.floor(count / info.frames * 30);
    this.snapshot();
   }
  });
  this.checkCancel();
  const pattern = path.join(folder, '%06d.png');
  if (entry.tool === 'png-svga') {
   await this.ff(['-xerror','-framerate',String(fps),'-start_number','0','-i',pattern,
    '-f','null','-'], entry, '检查 PNG 帧', [31,75], info.duration);
   this.checkCancel();
   entry.stage = '编码 SVGA';
   entry.progress = 75;
   this.snapshot();
   const file = path.join(temp, 'animation.svga');
   await fs.writeFile(file, await encodeSVGA(folder, info, () => this.checkCancel()));
   this.checkCancel();
   await this.publish(file, entry, entry.name, 'svga');
  } else {
   if (Math.ceil(info.height / 2) * 4 + 4 > 8192) {
    throw Error('PAG 透明视频超出尺寸范围，请先降低序列帧高度。');
   }
   const h264 = path.join(temp, 'video.h264');
   const {args, alphaY} = videoArgs(pattern, info, this.settings.pagQuality, h264);
   await this.ff(['-xerror', ...args], entry, '编码 PAG', [31,97], info.duration);
   this.checkCancel();
   if ((await fs.stat(h264)).size > 255 * 1024 * 1024) throw Error('PAG 预计超过 256 MB。');
   const file = path.join(temp, 'animation.pag');
   await fs.writeFile(file, encodePAG(await fs.readFile(h264), {...info, alphaY}));
   this.checkCancel();
   await this.publish(file, entry, entry.name, 'pag');
  }
  entry.resultFrames = info.frames;
  entry.resultNote = `${info.width}×${info.height} · ${fps} fps · ${info.frames} 帧 · 保留透明背景`;
 }
 async convert(e){const info=e.info,s=this.settings,temp=await fs.mkdtemp(path.join(os.tmpdir(),'frame-')),stem=path.basename(e.source,path.extname(e.source));try{this.checkCancel();if(isSequence(e.tool))return await this.convertSequence(e,temp);if(e.tool==='png-heic'){
  const renderer=await this.renderer();
  this.imageJobRenderer=renderer;
  let flat;
  try {
   this.checkCancel();e.stage='合成白底';e.progress=15;this.snapshot();
   flat=await renderer.compressImage(await fs.readFile(e.source),{...s,imageFormat:'heic'});
  } finally {this.imageJobRenderer=null;renderer.close();}
  this.checkCancel();
  const file=await require('./heic.cjs')(temp,Buffer.from(flat.base64,'base64'),flat.width,flat.height,s.imageQuality,
    args=>{this.checkCancel();return this.ff(args,e,'编码 HEIC',[25,90]);});
  this.checkCancel();await this.publish(file,e,stem,'heic');
  e.resultNote='HEIC · 白底 · 画质 '+s.imageQuality+'%';e.resultImageFormat='heic';
  e.resultWidth=flat.width;e.resultHeight=flat.height;return;
 }if(e.tool==='image'){
  const r=await this.renderer();this.imageJobRenderer=r;let result;
  try{this.checkCancel();e.stage='压缩图片';e.progress=15;this.snapshot();result=await r.compressImage(await fs.readFile(e.source),s);}finally{if(this.imageJobRenderer===r)this.imageJobRenderer=null;r.close();}
  this.checkCancel();e.progress=90;this.snapshot();const ext=result.format==='jpeg'?'jpg':result.format,file=path.join(temp,'image.'+ext);
  if(!result.keepOriginal)await fs.writeFile(file,Buffer.from(result.base64,'base64'));
  this.checkCancel();await this.publish(result.keepOriginal?e.source:file,e,stem+'-压缩',ext);
  e.resultNote=result.note;e.resultImageFormat=result.format;e.resultWidth=result.width;e.resultHeight=result.height;return;
 }if(e.tool==='mp3'){const sourceRate=info.bitrate||e.bytes*8/info.duration,q=s.audioQuality;let codec;if(q===100){codec=['-c:a','copy'];e.resultNote='高 · 100%：复制原音频流，避免重复压缩；体积可能基本不变。';}else if(q>=50&&sourceRate<=132000){codec=['-c:a','copy'];e.resultNote='源码率已较低，复制音频流以避免重复压缩。';}else if(q>=50){const initial=sourceRate>=224000?4:5,v=Math.max(0,initial-Math.round((q-50)/49*initial));codec=['-c:a','libmp3lame','-q:a',String(v)];e.resultNote=`质量档位 ${q}%：VBR，保留原声道与采样率。`;}else{const low=Math.max(32,Math.min(96,Math.floor(sourceRate*.7/1000))),upper=Math.max(low,Math.min(160,Math.floor(sourceRate/1000))),target=low+Math.floor((upper-low)*q/49),rate=[32,40,48,56,64,80,96,112,128,160,192,224,256,320].findLast(n=>n<=target)||32;codec=['-c:a','libmp3lame','-b:a',rate+'k'];e.resultNote=`质量档位 ${q}%：${rate} kbps，体积优先，复杂音乐可能有可闻损失。`;}const out=path.join(temp,'audio.mp3');await this.ff(['-i',e.source,'-map','0:a:0','-vn','-map_metadata','-1',...codec,'-id3v2_version','3','-write_xing','1',out],e,'压缩 MP3');this.checkCancel();if((await fs.stat(out)).size>=e.bytes){e.resultNote='此设置没有得到更小的文件，已保留原音频，避免额外损失。';await this.publish(e.source,e,stem+'-优化','mp3');}else await this.publish(out,e,stem+'-优化','mp3');return;}
 if(e.tool==='mp4-png'){const folder=path.join(temp,'PNG'),fps=s.pngFPS||info.fps,factor=s.pngSize?Math.min(1,s.pngSize/Math.max(info.width,info.height)):1,count=Math.ceil(info.duration*fps);if(count>30000||info.width*info.height*factor*factor*count>1e10)throw Error('PNG 序列预计过大，请降低帧率或尺寸。');await fs.mkdir(folder);const filters=[];if(s.pngFPS)filters.push('fps='+s.pngFPS);if(factor<1)filters.push(`scale=${Math.max(1,Math.floor(info.width*factor))}:${Math.max(1,Math.floor(info.height*factor))}:flags=lanczos`);await this.ff(['-i',e.source,'-map','0:v:0','-an',...(filters.length?['-vf',filters.join(',')]:[]),'-fps_mode','passthrough','-start_number','0','-c:v','png',path.join(folder,'frame_%06d.png')],e,'导出 PNG 序列');this.checkCancel();if(!(await fs.readdir(folder)).length)throw Error('没有提取到视频帧。');e.resultNote=s.pngFPS?`已按 ${s.pngFPS} fps 导出；PNG 不含声音。`:'逐帧导出解码画面；PNG 不含声音。';await this.publish(folder,e,stem+'-PNG','',true);return;}
 if(['svga-png','pag-png'].includes(e.tool)){
  const fps=s.pngFPS?Math.min(s.pngFPS,info.fps):info.fps,count=s.pngFPS?Math.max(1,Math.ceil(info.duration*fps)):info.frames;
  if(count>30000||info.width*info.height*count>1.5e9)throw Error('PNG 渲染量较大，请降低提取帧率或缩短动画。');
  const frames=await this.renderFrames(e,temp,fps,count,'frame_'),factor=s.pngSize?Math.min(1,s.pngSize/Math.max(info.width,info.height)):1;
  let folder=frames;const width=Math.max(1,Math.floor(info.width*factor)),height=Math.max(1,Math.floor(info.height*factor));
  if(factor<1){folder=path.join(temp,'PNG');await fs.mkdir(folder);await this.ff(['-framerate',String(fps),'-start_number','0','-i',path.join(frames,'frame_%06d.png'),'-vf',`scale=${width}:${height}:flags=lanczos`,'-frames:v',String(count),'-pix_fmt','rgba','-start_number','0','-c:v','png',path.join(folder,'frame_%06d.png')],e,'缩放 PNG 序列',[71,97]);}
  this.checkCancel();e.resultNote=`${width}×${height} · ${fps} fps · 保留透明背景；PNG 不含声音。`;
  await this.publish(folder,e,stem+'-PNG','',true);return;
 }
 if(e.tool==='svga-pag'){if(Math.ceil(info.height/2)*4+4>8192)throw Error('透明视频尺寸超出解码范围，请先缩小源素材。');const folder=await this.renderFrames(e,temp,info.fps,info.frames),h264=path.join(temp,'video.h264'),{args,alphaY}=videoArgs(path.join(folder,'%06d.png'),info,s.pagQuality,h264);await this.ff(args,e,'编码 PAG',[71,97]);this.checkCancel();const file=path.join(temp,'animation.pag');if((await fs.stat(h264)).size>255*1024*1024)throw Error('PAG 预计超过 256 MB，请缩短或缩小源素材。');await fs.writeFile(file,encodePAG(await fs.readFile(h264),{...info,alphaY}));this.checkCancel();e.resultNote=(s.pagQuality===0?'小体积：优先控制文件大小。':'均衡：适度提高视频编码品质，改善幅度取决于素材。')+' 保留原尺寸、帧率和透明背景；原图层会合并。';await this.publish(file,e,stem,'pag');return;}
 const fps=Math.min(s.gifFPS,info.fps),count=Math.max(1,Math.ceil(info.duration*fps));if(count>3000||info.width*info.height*count>1.5e9)throw Error('GIF 渲染量较大，请降低帧率或缩短源动画。');const folder=await this.renderFrames(e,temp,fps,count),factor=s.gifSize?Math.min(1,s.gifSize/Math.max(info.width,info.height)):1,width=Math.max(1,Math.floor(info.width*factor)),height=Math.max(1,Math.floor(info.height*factor)),scale=`scale=${width}:${height}:flags=lanczos,format=rgba`,colors=Math.max(64,Math.min(256,64+Math.floor(s.gifQuality*192/100))),local=s.gifQuality>=75,palette=`max_colors=${colors}:stats_mode=${local?'single':'full'}`,usage=`dither=${s.gifQuality<25?'bayer:bayer_scale=3':'sierra2_4a'}`+(local?':new=1':'');let graph;if(s.background==='transparent')graph=`[0:v]${scale},split[a][b];[a]palettegen=reserve_transparent=1:${palette}[p];[b][p]paletteuse=${usage}:alpha_threshold=128[out]`;else graph=`[0:v]${scale}[fg];color=c=${s.background}:s=${width}x${height}:r=${fps}[bg];[bg][fg]overlay=shortest=1:format=auto,split[a][b];[a]palettegen=reserve_transparent=0:${palette}[p];[b][p]paletteuse=${usage}[out]`;const file=path.join(temp,'animation.gif');await this.ff(['-framerate',String(fps),'-start_number','0','-i',path.join(folder,'%06d.png'),'-filter_complex',graph,'-map','[out]','-loop','0','-t',String(info.duration),file],e,'优化 GIF 调色板',[71,98]);this.checkCancel();e.resultFrames=count;e.resultNote=`${width}×${height} · ${fps} fps · ${colors} 色 · ${local?'逐帧':'全局'}调色板；GIF 无声音。`+(s.background==='transparent'?'半透明会转为透明或不透明。':'');await this.publish(file,e,stem,'gif');
 }finally{await fs.rm(temp,{recursive:true,force:true}).catch(err=>this.log('Temp cleanup: '+err.message));}}
 async handle(body){if(!body||typeof body.action!=='string')return;const e=this.entries.find(e=>e.id===body.id);switch(body.action){case'ready':this.snapshot();break;case'chooseFiles':await this.chooseInputs();break;case'chooseSequenceFolder':await this.chooseInputs(true);break;case'addPaths':if(Array.isArray(body.paths))await this.addFiles(body.paths);break;case'settings':await this.updateSettings(body);break;case'setTool':await this.switchTool(body.tool);break;case'select':await this.select(body.id);break;case'start':await this.startAll();break;case'cancel':this.cancel();break;case'retry':if(!this.busy&&e?.info)await this.start([e.id]);break;case'chooseOutput':if(!this.busy){const r=await this.dialog.showOpenDialog(this.window,{properties:['openDirectory','createDirectory'],defaultPath:this.outputDir});if(!r.canceled&&r.filePaths[0]){this.outputDir=r.filePaths[0];await this.persist({settings:this.settings,outputDir:this.outputDir});this.snapshot();}}break;case'openFolder':try{await fs.mkdir(this.outputDir,{recursive:true});await this.shell.openPath(this.outputDir);}catch{this.toast('无法打开输出文件夹。');}break;case'reveal':if(e?.output)this.shell.showItemInFolder(e.output);break;case'previewMedia':if(e){const error=await this.shell.openPath(body.result&&e.output?e.output:e.source);if(error)this.toast('无法打开系统播放器：'+error);}break;case'previewResult':if(e?.output&&path.extname(e.output)==='.gif'){const b=await fs.readFile(e.output);if(b.length<=128*1024*1024)this.send({type:'mediaPreview',id:e.id,kind:'gif-result',name:path.basename(e.output),info:e.info,poster:b.toString('base64')});else this.toast('GIF 超过预览上限，请在文件夹中打开。');}break;case'remove':if(e&&!['running','queued'].includes(e.status)){this.entries=this.entries.filter(x=>x!==e);if(this.selectedId===e.id)await this.switchTool(this.activeTool);this.snapshot();}break;case'clearDone':this.entries=this.entries.filter(x=>x.tool!==this.activeTool||x.status!=='done');if(!this.entries.some(x=>x.id===this.selectedId))await this.switchTool(this.activeTool);this.snapshot();break;case'previewError':this.toast('预览无法加载，请确认源文件完整。');break;}}
 dispose(){this.disposed=true;this.cancelRequested=true;this.child?.kill();for(const r of this.renderers)r.close();this.renderers.clear();}
}
module.exports={FrameController,defaults,settingsKey:key};
