import http from 'node:http';
import {readFile,readdir} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {build} from 'esbuild';

const root=resolve(import.meta.dirname,'../..');
const headers={'cache-control':'no-store','x-content-type-options':'nosniff','content-security-policy':"default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'"};
export async function verifyMenuSources(catalog,base=root){
  const hashes=catalog?.sourceHashes;
  if(!hashes || typeof hashes!=='object' || Array.isArray(hashes) || !Object.keys(hashes).length) return false;
  for(const [path,expected] of Object.entries(hashes)){
    if(!/^(?:src\/|tools\/verified-menus\/)[a-zA-Z0-9_./-]+\.mjs$/.test(path)||path.split('/').includes('..')||!/^[a-f0-9]{64}$/.test(expected))return false;
    try{const actual=createHash('sha256').update(await readFile(resolve(base,path))).digest('hex');if(actual!==expected)return false;}catch{return false;}
  }
  return true;
}
const json=(res,status,value)=>{res.writeHead(status,{...headers,'content-type':'application/json; charset=utf-8'});res.end(JSON.stringify(value));};
async function canonicalFiles(dir){let files=[];for(const e of await readdir(resolve(root,dir),{withFileTypes:true})){const p=`${dir}/${e.name}`;if(e.isDirectory())files.push(...await canonicalFiles(p));else if(e.isFile()&&/\.(?:mjs|js|json)$/.test(e.name)&&!e.name.startsWith('panel'))files.push(p);}return files;}
async function revision(){const paths=[...await canonicalFiles('src'),...await canonicalFiles('tools/architecture'),'package-lock.json'].sort();const hash=createHash('sha256');for(const p of paths){try{const bytes=await readFile(resolve(root,p));hash.update(p+'\0');hash.update(bytes);hash.update('\n');}catch(e){if(e.code!=='ENOENT')throw e;}}return hash.digest('hex');}
export function createPanelServer({snapshotBuilder,revisionProvider=revision}={}) {
  let cache, cacheRevision; let bundled; let menuBundle;
  async function bundle(){if(!bundled) bundled=build({entryPoints:[resolve(root,'src/architecture/panel-app.jsx')],bundle:true,write:false,format:'iife',platform:'browser',target:'es2022',outdir:'out',loader:{'.js':'jsx'},logLevel:'silent'}).catch(e=>{bundled=undefined;throw e});return bundled;}
  async function getMenuBundle(){if(!menuBundle)menuBundle=build({entryPoints:[resolve(root,'src/architecture/menus-app.jsx')],bundle:true,write:false,format:'iife',platform:'browser',target:'es2022',outdir:'out',logLevel:'silent'}).catch(e=>{menuBundle=undefined;throw e});return menuBundle;}
  async function getSnapshot(rev){if(cache&&cacheRevision===rev)return cache;const builder=snapshotBuilder??(await import(new URL('./navigation-snapshot.mjs',import.meta.url).href+'?revision='+rev)).buildNavigationSnapshot;const result=await builder({root});if(!result||!Array.isArray(result.messages)||!Array.isArray(result.groups))throw Error('Извлекатель вернул неполный снимок');cache=result;cacheRevision=rev;return result;}
  return http.createServer(async(req,res)=>{try{
    if(!/^(localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/.test(req.headers.host||''))return json(res,403,{error:'Только loopback'});
    if(req.method!=='GET')return json(res,405,{error:'Только чтение'});
    const url=new URL(req.url,`http://${req.headers.host}`);
    if(url.pathname==='/menus'){res.writeHead(200,{...headers,'content-type':'text/html; charset=utf-8'});return res.end(await readFile(new URL('menus.html',import.meta.url)));}
    if(url.pathname==='/api/menus'||url.pathname==='/api/menus/revision'){try{const bytes=await readFile(resolve(root,'spec/generated/verified-menus.json'));const catalog=JSON.parse(bytes);if(!await verifyMenuSources(catalog))return json(res,503,{error:'Каталог устарел. Обновите проверенные меню.'});return json(res,200,url.pathname==='/api/menus'?catalog:{revision:createHash('sha256').update(bytes).digest('hex')});}catch(error){if(error.code==='ENOENT')return json(res,503,{error:'Каталог проверенных меню ещё не создан'});throw error;}}
    if(url.pathname==='/assets/menus.js'||url.pathname==='/assets/menus.css'){const b=await getMenuBundle(),ext=url.pathname.endsWith('.css')?'.css':'.js',file=b.outputFiles.find(x=>x.path.endsWith(ext));if(!file)return json(res,404,{error:'Нет ресурса'});res.writeHead(200,{...headers,'content-type':ext==='.js'?'text/javascript; charset=utf-8':'text/css; charset=utf-8'});return res.end(file.contents);}
    if(url.pathname==='/'){res.writeHead(200,{...headers,'content-type':'text/html; charset=utf-8'});return res.end(await readFile(new URL('panel.html',import.meta.url)));}
    if(url.pathname==='/assets/panel.js'||url.pathname==='/assets/panel.css'){const b=await bundle(),ext=url.pathname.endsWith('.css')?'.css':'.js',file=b.outputFiles.find(x=>x.path.endsWith(ext));if(!file)return json(res,404,{error:'Нет ресурса'});res.writeHead(200,{...headers,'content-type':ext==='.js'?'text/javascript; charset=utf-8':'text/css; charset=utf-8'});return res.end(file.contents);}
    if(url.pathname==='/api/revision')return json(res,200,{revision:await revisionProvider()});
    if(url.pathname==='/api/navigation'){const rev=await revisionProvider();return json(res,200,{revision:rev,snapshot:await getSnapshot(rev)});}
    return json(res,404,{error:'Маршрут не найден'});
  }catch(error){return json(res,500,{error:error.message});}});
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){const port=Number(process.env.ARCHITECTURE_PORT||4173);if(!Number.isInteger(port)||port<0||port>65535)throw Error('Недопустимый порт');createPanelServer().listen(port,'127.0.0.1',function(){console.log(`Навигатор: http://127.0.0.1:${this.address().port}`);});}
