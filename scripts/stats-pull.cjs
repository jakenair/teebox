// READ-ONLY stats pull for public numbers (Firestore + Auth reads only; writes nothing; prints no emails).
// Run from the repo root:  node scripts/stats-pull.cjs
// Exclusions match the daily digest: test listings/users (functions/lib/testAccounts) and team accounts (config/meta via lib/metaGate).
// Definitions: LIVE = listings with status "active" after exclusions; value = sum(ask x quantity, quantity 1 when blank);
// active user = Auth sign-in/refresh, published a listing, sent a message, placed an order, or played a game in the window;
// bingo game = one player on one day (users/{uid}/bingoGames merged with legacy gameScores).
process.env.GCLOUD_PROJECT="teebox-market";
const FN=require("path").resolve(__dirname,"..","functions");
const admin=require(FN+"/node_modules/firebase-admin");admin.initializeApp({projectId:"teebox-market"});
const {isTestEmail,isTestListingDoc,isTestUserDoc}=require(FN+"/lib/testAccounts");
const metaGate=require(FN+"/lib/metaGate");
const TEST_UID=/^(mg_|qa_|pwbuyer_)/;
const ms=(v)=>v==null?null:(v.toMillis?v.toMillis():(typeof v==="number"?v:Date.parse(v)));
(async()=>{const db=admin.firestore();const now=Date.now();const D30=now-30*864e5,D7=now-7*864e5;
 const cfg=((await db.doc("config/meta").get()).data())||{};
 // Auth
 const auth=[];let tok;do{const r=await admin.auth().listUsers(1000,tok);auth.push(...r.users);tok=r.pageToken;}while(tok);
 const udocs=new Map((await db.collection("users").get()).docs.map(d=>[d.id,d.data()]));
 const excl=new Map();
 for(const u of auth){let why=null;if(TEST_UID.test(u.uid))why="test-uid";else if(isTestEmail(u.email))why="test-email";else if(isTestUserDoc(udocs.get(u.uid)))why="isTestAccount";else if(metaGate.isInternalAccount({uid:u.uid,email:u.email},cfg))why="team";if(why)excl.set(u.uid,why);}
 for(const [id,d] of udocs){if(!excl.has(id)&&(TEST_UID.test(id)||isTestUserDoc(d)))excl.set(id,"test-doc-no-auth");}
 const authUids=new Set(auth.map(u=>u.uid));const real=(uid)=>uid&&!excl.has(uid)&&!TEST_UID.test(uid);
 const exclWhy={};for(const w of excl.values())exclWhy[w]=(exclWhy[w]||0)+1;
 const realAuth=auth.filter(u=>!excl.has(u.uid));
 const anon=realAuth.filter(u=>!u.email&&!u.phoneNumber&&u.providerData.length===0).length;
 const out={at:new Date(now).toLocaleString("en-US",{timeZone:"America/Chicago"})+" CT",users:{authTotal:auth.length,excluded:exclWhy,registeredReal:realAuth.length,ofWhichAnonymousNoLogin:anon,userDocs:udocs.size}};
 // Listings
 const L=(await db.collection("listings").get()).docs;
 const st={},stReal={};let live=[],demo=0,testL=0,teamL=0;const allReal=[];
 for(const d of L){const l=d.data();st[l.status]=(st[l.status]||0)+1;
  if(l.isDemo===true){demo++;continue;} if(isTestListingDoc(l,d.id)||excl.get(l.sellerId)&&excl.get(l.sellerId)!=="team"){testL++;continue;} if(excl.get(l.sellerId)==="team"){teamL++;continue;}
  stReal[l.status]=(stReal[l.status]||0)+1;allReal.push({id:d.id,...l});if(l.status==="active")live.push({id:d.id,...l});}
 const price=(l)=>typeof l.askCents==="number"?l.askCents:Math.round(Number(l.ask||0)*100);
 const qty=(l)=>Number.isFinite(Number(l.quantity))&&Number(l.quantity)>0?Number(l.quantity):1;
 const sumC=live.reduce((a,l)=>a+price(l)*qty(l),0);
 const bySeller={};for(const l of live){bySeller[l.sellerId]=bySeller[l.sellerId]||{n:0,c:0};bySeller[l.sellerId].n++;bySeller[l.sellerId].c+=price(l)*qty(l);}
 const BG="lH4T9H5Ox2ep4mEMmMsSC40f5HS2";
 const dupe={};for(const l of live){if(l.ebaySourceItemId){dupe[l.ebaySourceItemId]=(dupe[l.ebaySourceItemId]||0)+1;}}
 const titleDupe={};for(const l of live){const k=l.sellerId+"|"+String(l.title).toLowerCase().trim();titleDupe[k]=(titleDupe[k]||0)+1;}
 const top=live.slice().sort((a,b)=>price(b)-price(a)).slice(0,6).map(l=>({id:l.id,usd:price(l)/100,qty:qty(l),title:String(l.title).slice(0,50),bg:l.sellerId===BG}));
 const stagedN=(await db.collection("baygolfStaging").count().get()).data().count;
 out.listings={allDocsByStatus:st,dropped:{isDemo:demo,test:testL,team:teamL},realByStatus:stReal,LIVE:live.length,liveBayGolf:(bySeller[BG]||{n:0}).n,liveOtherSellers:live.length-((bySeller[BG]||{n:0}).n),
  qtyOver1:live.filter(l=>qty(l)>1).map(l=>({id:l.id,qty:qty(l)})),noPrice:live.filter(l=>price(l)<=0).length,noPhotos:live.filter(l=>!(l.photos||[]).length).length,
  valueUSD:sumC/100,valueBayGolfUSD:((bySeller[BG]||{c:0}).c)/100,valueOthersUSD:(sumC-((bySeller[BG]||{c:0}).c))/100,top,
  sellersWithLive:Object.keys(bySeller).length,dupEbayIdsLive:Object.entries(dupe).filter(([,n])=>n>1).length,bayGolfImportsLive:live.filter(l=>l.sellerId===BG&&l.ebaySourceItemId).length,bayGolfOwnLive:live.filter(l=>l.sellerId===BG&&!l.ebaySourceItemId).length,sameSellerSameTitleLive:Object.values(titleDupe).filter(n=>n>1).length,
  bayGolfStagedNotCounted:stagedN,priceFields:{askCents:live.filter(l=>typeof l.askCents==="number").length,ask:live.filter(l=>l.ask!=null).length}};
 // orders
 const O=(await db.collection("orders").get()).docs.map(d=>({id:d.id,...d.data()}));
 const oLive=O.filter(o=>o.livemode===true),oKeys={};for(const o of O){const k=String(o.livemode)+"/"+o.status;oKeys[k]=(oKeys[k]||0)+1;}
 out.orders={total:O.length,byLivemodeStatus:oKeys};
 const soldReal=allReal.filter(l=>l.status==="sold");
 out.listings.soldRealListings=soldReal.length;
 // activity
 const act={signin:new Set(),listed:new Set(),messaged:new Set(),bought:new Set(),played:new Set()};const act7={signin:new Set(),listed:new Set(),messaged:new Set(),bought:new Set(),played:new Set()};
 const mark=(k,uid,t)=>{if(!real(uid)||!authUids.has(uid)||!t)return;if(t>=D30)act[k].add(uid);if(t>=D7)act7[k].add(uid);};
 for(const u of realAuth){const t=Math.max(Date.parse(u.metadata.lastSignInTime||0)||0,Date.parse(u.metadata.lastRefreshTime||0)||0);mark("signin",u.uid,t);}
 for(const l of allReal)mark("listed",l.sellerId,ms(l.publishedAt)||(l.createdAtBackdated?null:ms(l.createdAt)));
 for(const o of O)mark("bought",o.buyerId,ms(o.createdAt));
 const C=(await db.collection("conversations").get()).docs;let convSample=null;
 for(const d of C){const c=d.data();convSample=convSample||Object.keys(c).join(",");const t=ms(c.lastMessageAt||c.updatedAt||c.createdAt);const who=c.lastSenderId||c.lastMessageSenderId;if(who)mark("messaged",who,t);else for(const p of (c.participants||[]))mark("messaged",p,t);}
 out.convKeys=convSample;
 // games
 const BGm=(await db.collectionGroup("bingoGames").get()).docs.map(d=>({uid:d.ref.parent.parent.id,date:d.id,...d.data()}));
 const GS=(await db.collection("gameScores").get()).docs.map(d=>d.data());
 const key=(g)=>g.uid+"|"+g.date;const allB=new Map();for(const g of GS)if(g.uid&&g.date)allB.set(key(g),{uid:g.uid,date:g.date,src:"legacy",solved:!!g.solvedAt,done:!!(g.completedAt||g.solvedAt)});
 for(const g of BGm)allB.set(key(g),{uid:g.uid,date:g.date,src:"bingoGames",solved:!!g.solvedAt,done:!!(g.solvedAt||g.clientWonAt||g.completedAt),t:ms(g.syncedAt)||g.startedAt});
 const bAll=[...allB.values()];const bReal=bAll.filter(g=>real(g.uid));const d30s=new Date(D30).toISOString().slice(0,10);
 const tOf=(g)=>g.t||Date.parse(g.date+"T12:00:00Z");
 for(const g of bReal){mark("played",g.uid,tOf(g));}
 out.bingo={docs:{bingoGames:BGm.length,gameScoresLegacy:GS.length,unionUidDate:bAll.length},excludedTestTeamGames:bAll.length-bReal.length,
  gamesAllTime:bReal.length,completedAllTime:bReal.filter(g=>g.done).length,solvedAllTime:bReal.filter(g=>g.solved).length,solvedLast30d:bReal.filter(g=>g.solved&&tOf(g)>=D30).length,uniquePlayers:new Set(bReal.map(g=>g.uid)).size,uniquePlayersWithAccountNow:new Set(bReal.filter(g=>authUids.has(g.uid)).map(g=>g.uid)).size,
  gamesLast30d:bReal.filter(g=>tOf(g)>=D30).length,playersLast30d:new Set(bReal.filter(g=>tOf(g)>=D30).map(g=>g.uid)).size,firstDate:bReal.map(g=>g.date).sort()[0],lastDate:bReal.map(g=>g.date).sort().pop(),
  firstBingoGamesDate:BGm.map(g=>g.date).sort()[0],firstLegacyDate:GS.map(g=>g.date).filter(Boolean).sort()[0],
  topPlayerShare:(()=>{const c={};for(const g of bReal)c[g.uid]=(c[g.uid]||0)+1;const v=Object.values(c).sort((a,b)=>b-a);return {top1:v[0],top5:v.slice(0,5).reduce((a,b)=>a+b,0),playedOnce:v.filter(n=>n===1).length};})()};
 const S9=(await db.collectionGroup("sundayNineGames").get()).docs.map(d=>({uid:d.ref.parent.parent.id,date:d.id,...d.data()}));const s9r=S9.filter(g=>real(g.uid));
 for(const g of s9r)mark("played",g.uid,ms(g.updatedAt||g.finishedAt||g.createdAt||g.startedAt)||Date.parse(g.date+"T12:00:00Z"));
 const S9D=(await db.collection("sundayNineDaily").get()).docs.map(d=>({date:d.id,...d.data()}));
 out.sundayNine={gameDocs:S9.length,realGames:s9r.length,uniquePlayers:new Set(s9r.map(g=>g.uid)).size,last30d:s9r.filter(g=>Date.parse(g.date+"T12:00:00Z")>=D30).length,first:s9r.map(g=>g.date).sort()[0],dailyAggPlaysSum:S9D.reduce((a,d)=>a+(d.plays||0),0),dailyDays:S9D.length,sampleKeys:S9[0]?Object.keys(S9[0]).join(","):""};
 const PP=(await db.collectionGroup("played").get()).docs.filter(d=>d.ref.path.startsWith("passport/")).map(d=>({uid:d.ref.parent.parent.id,course:d.id,...d.data()}));const ppr=PP.filter(p=>real(p.uid));
 for(const p of ppr)mark("played",p.uid,ms(p.createdAt||p.updatedAt||p.playedAt||p.addedAt));
 out.passport={playedDocs:PP.length,realCoursesLogged:ppr.length,uniqueUsers:new Set(ppr.map(p=>p.uid)).size,uniqueCourses:new Set(ppr.map(p=>p.course)).size,sampleKeys:PP[0]?Object.keys(PP[0]).join(","):""};
 const un=(a)=>new Set([...a.signin,...a.listed,...a.messaged,...a.bought,...a.played]);
 const sz=(a)=>Object.fromEntries(Object.entries(a).map(([k,v])=>[k,v.size]));
 out.active={d30:{union:un(act).size,...sz(act)},d7:{union:un(act7).size,...sz(act7)}};
 const FS=(await db.collection("featuredShops").get()).docs.map(d=>d.data());
 out.featuredShops={docs:FS.length,active:FS.filter(f=>f.active===true).length,names:FS.filter(f=>f.active===true).map(f=>f.displayName),activeWithLiveListings:FS.filter(f=>f.active===true&&bySeller[f.sellerId]).length};
 out.sellerSpread=Object.values(bySeller).map(s=>s.n).sort((a,b)=>b-a).slice(0,8);
 console.log(JSON.stringify(out,null,1));process.exit(0);
})().catch(e=>{console.error(e);process.exit(1)});
