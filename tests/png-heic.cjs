// Run on macOS with the native binary and a clean Electron executable.
const fs=require('node:fs'), path=require('node:path'), os=require('node:os');
const assert=require('node:assert/strict');
const {execFileSync}=require('node:child_process');
const {PNG}=require('../windows/node_modules/pngjs');
const root=fs.mkdtempSync(path.join(os.tmpdir(),'frame-heic-'));
console.log(root);
const input=path.join(root,'透明.png');
const png=new PNG({width:129,height:97});
for(let i=0;i<png.data.length;i+=4){
  const x=i/4%png.width;
  png.data.set([220,20,30,x<40?0:x<80?128:255],i);
}
fs.writeFileSync(input,PNG.sync.write(png));
for(const [index,exe] of process.argv.slice(2).entries()){
 const out=path.join(root,String(index));fs.mkdirSync(out);
 const args=index?[path.resolve(__dirname,'../windows/app'),'--test-state',path.join(root,'state')]:[];
 execFileSync(exe,[...args,'--tool','png-heic','--smoke-test',input,'--output',out,'--output-quality','20','--smoke-reexport-quality','95'],{timeout:60000,stdio:'inherit'});
 const files=fs.readdirSync(out).filter(f=>f.endsWith('.heic'));
 assert.equal(files.length,2);
 const results=files.map(name=>{
  const file=path.join(out,name),decoded=file+'.png';
  const data=fs.readFileSync(file);
  assert.equal(data.toString('ascii',4,12),'ftypheic');
  execFileSync('sips',['-s','format','png',file,'--out',decoded]);
  const img=PNG.sync.read(fs.readFileSync(decoded));
  const green=x=>img.data[(40*img.width+x)*4+1];
  console.log(name,img.width,img.height,green(10),green(60),green(100));
  assert.deepEqual([img.width,img.height],[129,97]);
  assert.ok(green(10)>240 && Math.abs(green(60)-137)<32 && green(100)<60);
  return data;
 });
 assert.ok(!results[0].equals(results[1]));
}
