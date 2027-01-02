// Retakes the readme screenshots from the real extension with made-up pages.
// Usage: node scripts/capture-screenshots.js [output folder, default assets/screenshots]
// A throwaway profile visits *.example.* sites served from this machine, so no
// real browsing appears. Trails gets a made-up morning through the same
// projection the page uses, because Chrome cannot backdate visits.
const path=require("path");
const http=require("http");
const {chromium}=require("@playwright/test");
const {mountChronology}=require("../tests/e2e/trails-fixture.js");
const R=path.resolve(__dirname,"..");
const OUT=path.resolve(process.argv[2]||path.join(R,"assets/screenshots"));
const H={"docs.example.com":["#2f6fde","D"],"maps.example.org":["#2e9e5b","M"],"journal.example.net":["#b0479a","J"],"code.example.com":["#e07b2c","C"],"recipes.example.org":["#c93c3c","R"],"music.example.net":["#7a55d6","♪"]};
const P={
"http://docs.example.com/":"Coastal handbook",
"http://docs.example.com/tides":"Reading a tide table",
"http://docs.example.com/swell-period":"Swell period and wave height",
"http://maps.example.org/":"Coast maps",
"http://maps.example.org/coast-trail":"Coast trail map and access points",
"http://journal.example.net/":"Shoreline Journal",
"http://journal.example.net/kelp-forests":"How kelp forests recover",
"http://journal.example.net/tide-pools":"Field notes: tide pools at low water",
"http://code.example.com/":"Code: your projects",
"http://code.example.com/tide-chart":"tide-chart: a small plotting library",
"http://code.example.com/tide-chart/pull/12":"Draw tide charts in local time · Pull request 12",
"http://recipes.example.org/chowder":"Weeknight chowder",
"http://music.example.net/harbor":"Harbor Lights: a playlist"};
const art=u=>{const [c]=H[new URL(u).host];const n=u.length%7;return `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630"><rect width="1200" height="630" fill="${c}"/><circle cx="${300+n*90}" cy="210" r="110" fill="#fff3d6"/>${[0,1,2].map(i=>`<path d="M0 ${360+i*80} Q300 ${280+i*80+n*9} 600 ${360+i*80} T1200 ${360+i*80} V630 H0Z" fill="#06231f" opacity=".45"/>`).join("")}</svg>`;};
const icon=h=>{const [c,l]=H[h];return "data:image/svg+xml,"+encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="6" fill="${c}"/><text x="16" y="23" font-family="Helvetica" font-weight="700" font-size="20" text-anchor="middle" fill="white">${l}</text></svg>`);};
(async()=>{
 const srv=http.createServer((q,r)=>{const h=q.headers.host,u="http://"+h+q.url;
  if(q.url==="/icon.svg"&&H[h]){r.writeHead(200,{"Content-Type":"image/svg+xml"});return r.end(decodeURIComponent(icon(h).split(",").slice(1).join(",")));}
  if(q.url.startsWith("/art?")&&H[h]){r.writeHead(200,{"Content-Type":"image/svg+xml"});return r.end(art(decodeURIComponent(q.url.slice(5))));}
  const t=P[u];if(!t){r.writeHead(404);return r.end();}
  const img="http://"+h+"/art?"+encodeURIComponent(u);
  const links=Object.keys(P).filter(x=>new URL(x).host===h&&x!==u).map(x=>`<p><a href="${x}">${P[x]}</a></p>`).join("");
  r.writeHead(200,{"Content-Type":"text/html; charset=utf-8"});
  r.end(`<!doctype html><html lang=en><title>${t}</title><link rel=icon type="image/svg+xml" href="/icon.svg"><meta property="og:image" content="${img}"><main><article><h1>${t}</h1><img src="${img}" width=900 height=472>${"<p>Made-up page text about the coast, its tides and its trails.</p>".repeat(30)}${links}</article></main>`);});
 await new Promise(d=>srv.listen(0,"127.0.0.1",d));
 const c=await chromium.launchPersistentContext("",{headless:false,viewport:{width:1280,height:800},args:["--headless=new",`--disable-extensions-except=${R}`,`--load-extension=${R}`,"--no-first-run","--hide-scrollbars",`--host-resolver-rules=MAP *.example.* 127.0.0.1:${srv.address().port}`]});
 const V=async(p,u,ms=350)=>{await p.goto(u);await p.waitForTimeout(ms);};
 const tab=async()=>c.newPage();
 const D="http://docs.example.com",M="http://maps.example.org",J="http://journal.example.net",C="http://code.example.com";
 const v=c.pages()[0];
 for(let i=0;i<4;i++)for(const u of [D+"/",C+"/",J+"/",M+"/"])await V(v,u,150);
 await V(v,J+"/kelp-forests",2500);await V(v,J+"/",300);await V(v,J+"/tide-pools",2500);await V(v,D+"/tides",1500);
 const open=[D+"/swell-period",M+"/coast-trail",C+"/tide-chart/pull/12",C+"/tide-chart",D+"/tides"];
 for(const [i,u] of open.entries()){const t=i?await tab():v;await V(t,u,2500);}
 const n=await tab();await n.setViewportSize({width:1280,height:800});
 const id=await(async()=>{await n.goto("chrome://newtab/");return n.evaluate(()=>chrome.runtime.id);})();
 await n.evaluate(async()=>{const w=async a=>chrome.windows.create({url:a,focused:false});await w(["http://recipes.example.org/chowder","http://music.example.net/harbor","http://journal.example.net/"]);
  for(const [title,url] of [["Reading a tide table","http://docs.example.com/tides"],["Field notes: tide pools at low water","http://journal.example.net/tide-pools"],["How kelp forests recover","http://journal.example.net/kelp-forests"],["tide-chart: a small plotting library","http://code.example.com/tide-chart"],["Coast maps","http://maps.example.org/"]])await chrome.bookmarks.create({title,url});});
 await n.waitForTimeout(2500);
 const B=`chrome-extension://${id}/src/newtab/`;
 await n.evaluate(async()=>chrome.storage.local.set({tabtopiaFrequentPreferencesV1:{pins:["docs.example.com","code.example.com","journal.example.net","maps.example.org","music.example.net"].map(h=>({url:`http://${h}/`.replace("music.example.net/","music.example.net/harbor")}))}}));
 // The development-only state panel is not part of a normal view.
 const noDev="#startPageStateInspector{display:none!important}";
 const shot=async(name,u,prep)=>{await n.goto(B+u);await n.reload();await n.addStyleTag({content:noDev});await n.mouse.move(1275,795);await n.waitForTimeout(2500);if(prep)await prep();await n.screenshot({path:`${OUT}/${name}.png`});};
 await shot("home","newtab.html#/home");
 await shot("tabs","newtab.html#/treemap",async()=>{await n.locator('#treemap .cell[aria-label^="Coast trail"]').click();await n.mouse.move(1275,795);await n.waitForTimeout(1500);});
 await n.setViewportSize({width:1280,height:860});
 await shot("search","newtab.html#/home",async()=>{const i=n.locator("#tabSearch");await i.click();await i.pressSequentially("tide last:7d :");await n.getByRole("listbox",{name:"Search filters"}).waitFor();await n.waitForTimeout(1500);});
 await n.locator("#tabSearch").fill("");
 // Trails: the same projection the page uses, over made-up visits spread across a morning.
 const now=new Date(2026,11,30,11,50).getTime(),m=60000;
 const e=(u,min,ref)=>({title:P[u],url:u,timestamp:now-min*m,...(ref?{referer:ref}:{})});
 const w=(id,wid,u,min,x={})=>({id,windowId:wid,title:P[u],url:u,lastAccessed:now-min*m,...x});
 const hv=[[J+"/",170],[J+"/kelp-forests",163],[M+"/",95],[C+"/",60],["http://recipes.example.org/chowder",18]];
 const fx={now,currentWindowId:10,windows:[
  {id:10,focused:true,tabs:[w(101,10,D+"/tides",14,{active:true}),w(102,10,D+"/swell-period",40,{openerTabId:101}),w(103,10,M+"/coast-trail",6,{openerTabId:101})]},
  {id:20,focused:false,tabs:[w(201,20,C+"/tide-chart/pull/12",30,{active:true}),w(202,20,C+"/tide-chart",74)]}],
  tabHistory:[[101,[e(D+"/",150),e(D+"/tides",141),e(J+"/tide-pools",122),e(D+"/tides",104),e(D+"/tides",14)]],[102,[e(D+"/swell-period",92,D+"/tides"),e(D+"/swell-period",40)]],[103,[e(M+"/coast-trail",26,D+"/tides"),e(M+"/coast-trail",6)]],[201,[e(C+"/",84),e(C+"/tide-chart/pull/12",55),e(C+"/tide-chart/pull/12",30)]],[202,[e(C+"/tide-chart",74)]]],
  activityByTab:{},historyItems:hv.map(([u,t])=>({title:P[u],url:u,lastVisitTime:now-t*m})),
  visitsByUrl:Object.fromEntries(hv.map(([u,t],i)=>[u,[{visitId:"v"+i,visitTime:now-t*m,transition:"link"}]]))};
 await n.goto(B+"graph.html");await n.waitForTimeout(1500);await mountChronology(n,fx);
 await n.locator('[data-testid=fixture-trails] .trails-page[data-event-id="current:103"] .trails-page-title').click();
 await n.mouse.move(1275,5);await n.evaluate(()=>{document.activeElement?.blur();window.scrollTo(0,0);});await n.setViewportSize({width:1280,height:1100});await n.waitForTimeout(800);
 await n.screenshot({path:OUT+"/trails.png"});
 srv.close();srv.closeAllConnections();
 await c.close();
})().catch(e=>{console.error(e);process.exit(1);});
