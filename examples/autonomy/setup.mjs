// Generate only a tiny local input repository. No model calls, network or production data.
import {execFileSync} from 'node:child_process';
import {mkdirSync,writeFileSync} from 'node:fs';
import {join,resolve} from 'node:path';
const [folder,chrome,playwright,model='gpt-6.3-astra',effort='medium']=process.argv.slice(2);
if(!folder || !chrome || !playwright) throw Error('setup.mjs NEW_DIR CHROME PLAYWRIGHT [MODEL EFFORT]');
const root=resolve(folder),source=join(root,'source');
mkdirSync(root);mkdirSync(source);
const git=(...args)=>execFileSync('git',args,{cwd:source,encoding:'utf8'}).trim();
git('init','--template=','-q');
writeFileSync(join(source,'index.html'),`<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>河港观测站</title>
<style>body{background:#f7f5ef;color:#143b40;margin:5%;font-family:system-ui} main{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(400px,100%),1fr));gap:24px}section{background:white;padding:24px;border-radius:12px}</style>
<h1>河港观测站</h1><main><section id="water"></section><section id="traffic"></section></main>
<script src="water.js"></script><script src="traffic.js"></script></html>`);
for(const name of ['water','traffic']) writeFileSync(join(source,name+'.js'),'// empty\n');
git('add','.');git('-c','user.name=Local Demo','-c','user.email=demo@example.invalid','commit','-qm','seed');
const route={model,effort,seconds:600,tokens:10000000,rounds:100};
const probe=(id,expr)=>[['open','index.html'],['shot',id],['eval',expr]];
const tasks=[
  {id:'water',title:'七日水位',goal:'在 #water 里用原生 SVG 实现一张精致的七日水位折线图，数据 3、4、6、5、8、7、9 米。含标题、起止值、单位。只改 water.js。',
    criteria:['真实 SVG 折线，走势与数据一致，文字清楚。'],deps:[],allow:['water.js'],visual:true,
    probe:probe('water',"!!document.querySelector('#water svg') && document.querySelector('#water').innerText.includes('米')")},
  {id:'traffic',title:'今日船流',goal:'在 #traffic 里用原生网页实现精致的进港、出港双条形图，进港 18 艘，出港 12 艘。含标题、数值、单位。只改 traffic.js。',
    criteria:['双条形图，进港 18 艘、出港 12 艘，长度比例和标注明确。'],deps:[],allow:['traffic.js'],visual:true,
    probe:probe('traffic',"['18','12','艘'].every(s=>document.querySelector('#traffic').innerText.includes(s))")},
];
writeFileSync(join(root,'manifest.json'),JSON.stringify({
  version:1,name:'河港观测站',source,sha:git('rev-parse','HEAD'),
  design:'制作一页中文离线河港简报。两张卡片独立制作，白底深绿主色、琥珀强调，图形可读，无第三方依赖。另一张空卡片由并行任务负责，整合前只验自己的卡片。',
  browser:{chrome:resolve(chrome),playwright:resolve(playwright)},roles:{actor:route,critic:route},
  limits:{seconds:1800,concurrency:2,tokens:100000000,redos:1},tasks,
  integration:{visual:true,criteria:['同一页面两图均正确可见，没有脚本冲突或相互遮挡。'],
    probe:probe('integrated',"!!document.querySelector('#water svg') && document.querySelector('#traffic').innerText.includes('18')")}
},null,2));
console.log(join(root,'manifest.json'));
