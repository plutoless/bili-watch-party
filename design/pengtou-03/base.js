// Disposable 03 interaction study. Three switchable interactions use the same two hand-modelled characters.
import * as T from 'three';
import {mergeGeometries} from 'three/examples/jsm/utils/BufferGeometryUtils.js';
const $=q=>document.querySelector(q), stage=$('#stage'), reduced=matchMedia('(prefers-reduced-motion:reduce)').matches;
const tau=Math.PI*2, sin=Math.sin,cos=Math.cos,clip=x=>Math.max(0,Math.min(x,1)),ease=x=>1-(1-clip(x))**3, smooth=x=>clip(x)**2*(3-2*clip(x)), mix=(a,b,p)=>a+(b-a)*p;
let seed=251;function rnd(){seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed/4294967296}
const V=(x=0,y=0,z=0)=>new T.Vector3(x,y,z);
function group(parent,x=0,y=0,z=0){let g=new T.Group();parent.add(g);g.position.set(x,y,z);return g}
function mesh(parent,geo,mat,x=0,y=0,z=0){let m=new T.Mesh(geo,mat);parent.add(m);m.position.set(x,y,z);return m}
const mat=(color,extras={})=>new T.MeshStandardMaterial({roughness:.74,color,...extras});
const ballGeo=new T.SphereGeometry(1,34,23),eyeMat=mat(0xfff7e9,{roughness:.36}),pupilMat=mat(0x361d29,{roughness:.22}),glintMat=new T.MeshBasicMaterial({color:0xffffff});
function ell(parent,m,x,y,z,a,b=a,c=a){const o=mesh(parent,ballGeo,m,x,y,z);o.scale.set(a,b,c);return o}
let renderer;
try{renderer=new T.WebGLRenderer({canvas:$('#duo'),antialias:true,alpha:true,powerPreference:'low-power',preserveDrawingBuffer:true})}catch{$('#still').hidden=false;$('#duo').hidden=true}
const scene=new T.Scene(),cam=new T.OrthographicCamera(-3.2,3.2,2.302,-2.302,.1,40);
cam.position.set(0,0,12);cam.lookAt(0,0,0);
let hemi=new T.HemisphereLight(0xfffaff,0xffc198,1.6),key=new T.DirectionalLight(0xfff6e9,2.24),rim=new T.DirectionalLight(0xffedbe,2);
key.position.set(-4,7,5);rim.position.set(3,5,-3);scene.add(hemi,key,rim);
const root=group(scene,0,-.14,0);
function texture(fn,n=256){let c=document.createElement('canvas');c.width=c.height=n;fn(c.getContext('2d'),n);let t=new T.CanvasTexture(c);t.colorSpace=T.SRGBColorSpace;return t}
const shadowTex=texture((c,n)=>{let g=c.createRadialGradient(128,128,0,128,128,128);g.addColorStop(0,'#35162399');g.addColorStop(.58,'#4a242147');g.addColorStop(1,'#552a1d00');c.fillStyle=g;c.fillRect(0,0,n,n)});
function shade(x,y,w,h){let s=mesh(root,new T.PlaneGeometry(w,h),new T.MeshBasicMaterial({map:shadowTex,transparent:true,depthWrite:false}),x,y,-2);return s}
const shadowA=shade(-1,-1.66,3.45,.64),shadowB=shade(1.08,-1.67,3.12,.6);
const palette=[['#fb6a06','#ff8c13','#bb3805'],['#9e3ae0','#c460f9','#601ba3']];
function plush(parent,k,rx,ry,rz,taper,count,arm=false){
 const g=group(parent),base=palette[k],col=new T.Color(base[0]);
 function surface(u,phi){
  const rad=Math.sqrt(Math.max(0,1-u*u))*(1-taper*u);
  return V(rx*rad*cos(phi),ry*(u<-.7&&!arm?-.7+(u+.7)*.58:u),rz*rad*sin(phi))
 }
 let geo=new T.SphereGeometry(1,56,44),aa=geo.attributes.position;
 for(let i=0;i<aa.count;i++){let a=surface(aa.getY(i),Math.atan2(aa.getZ(i),aa.getX(i)));aa.setXYZ(i,a.x,a.y,a.z)}
 geo.computeVertexNormals();mesh(g,geo,mat(col,{roughness:1}));
 // Every tapered strand has its own root, tip, length, comb direction and warm rim.
 const p=new Float32Array(count*9),c=new Float32Array(count*9);
 const light=V(-.48,.76,.47).normalize(),hi=new T.Color(base[1]),lo=new T.Color(base[2]);
 for(let i=0;i<count;i++){
  let u=2*rnd()-1,ang=(rnd()*1.24-.12)*Math.PI;
  const a=surface(u,ang), normal=V(a.x/(rx*rx),u/ry+taper*.42,a.z/(rz*rz)).normalize();
  const wind=sin(a.x*9+a.y*4)*.17+sin(a.z*13+a.y*11)*.09;
  let dir=V(normal.x*.47+wind+(rnd()-.5)*.47,normal.y*.44-.7+rnd()*.29,normal.z*.61+.13).normalize();
  if(u>.89)dir.lerp(normal,.8*(u-.89)/.11);
  let side=V(-dir.y,dir.x,rnd()-.5).normalize().multiplyScalar((arm?.009:.012)*(.5+rnd()));
  const len=(arm?.071:.115)*(.6+rnd()*.76),tip=a.clone().addScaledVector(dir,len).addScaledVector(normal,.032);
  const str=clip(.51+normal.dot(light)*.32+u*.12+rnd()*.3-.15);
  let ink=lo.clone().lerp(col,clip(str*1.58)).lerp(hi,clip((str-.43)*1.82));
  if(!arm&&a.z>0){
   const eye=Math.hypot(Math.abs(a.x)-.30,a.y-(k?.27:.46));
   ink.multiplyScalar(.98-.55*clip((.49-eye)/.25)-.17*clip((.52-Math.hypot(a.x,a.y+.1))/.28));
  }
  const brightness=(.55+.62*rnd())*(1+.54*Math.max(0,normal.y+normal.x*.45-.5));
  a.clone().sub(side).toArray(p,i*9);a.clone().add(side).toArray(p,i*9+3);tip.toArray(p,i*9+6);
  ink.multiplyScalar(brightness*.79);ink.toArray(c,i*9);ink.toArray(c,i*9+3);ink.multiplyScalar(1.59);ink.toArray(c,i*9+6)
 }
 const fur=new T.BufferGeometry();fur.setAttribute('position',new T.BufferAttribute(p,3));fur.setAttribute('color',new T.BufferAttribute(c,3));
 mesh(g,fur,new T.MeshBasicMaterial({vertexColors:true,side:T.DoubleSide}));return g
}
function eye(face,x,y,z){
 const pivot=group(face,x,y,z);ell(pivot,eyeMat,0,0,0,.321,.338,.309);
 const gaze=group(pivot);ell(gaze,pupilMat,0,0,.282,.142,.159,.059);ell(gaze,glintMat,.05,.064,.334,.032);ell(gaze,glintMat,-.051,.034,.337,.014);
 const lid=mesh(face,new T.TubeGeometry(new T.QuadraticBezierCurve3(V(-.2,.05,0),V(0,-.1,.02),V(.2,.05,0)),10,.032,7,false),pupilMat,x,y,z+.16);
 return {pivot,gaze,lid}
}
const smile=texture(c=>{
 c.beginPath();c.moveTo(21,58);c.bezierCurveTo(42,22,76,60,128,55);c.bezierCurveTo(180,53,231,12,236,59);c.bezierCurveTo(248,145,199,228,130,228);c.bezierCurveTo(60,228,2,123,21,58);c.closePath();
 let grad=c.createLinearGradient(0,42,0,220);grad.addColorStop(0,'#390d22');grad.addColorStop(1,'#a92636');c.fillStyle=grad;c.fill();c.clip();
 c.fillStyle='#ff7771';c.beginPath();c.ellipse(119,226,85,70,.03,0,tau);c.fill()
});
const grinMat=new T.MeshBasicMaterial({map:smile,transparent:true,depthWrite:false});
function friend(k){
 const pivot=group(root),body=group(pivot),tall=!k;
 const height=tall?1.67:1.22,w=tall?1.30:1.18,depth=tall?1.08:.99;
 plush(body,k,w,height,depth,tall?.285:.145,34500);
 const face=group(body,0,k?.26:.34,k?1.04:1.09);
 const eyes=[eye(face,-.305,.215,0),eye(face,.305,.215,0)];
 const mouth=mesh(face,new T.PlaneGeometry(k?.48:.56,k?.41:.47),grinMat,0,-.32,.214);
 const arm=group(body,k?.36:-.42,k?-.50:-.38,depth*.8);
 const paw=plush(arm,k,.68,.245,.24,0,4200,true);paw.position.x=k?-.615:.615;
 const foot=group(body,k?.11:-.13,-height*.78,.37);ell(foot,mat(palette[k][0]),0,0,0,.61,.226,.38);
 return {body,pivot,face,eyes,mouth,arm,height,k}
}
const orange=friend(0),purple=friend(1);
function popcornModel(){
 const pieces=[],yellow=new T.Color('#e79934'),white=new T.Color('#fff5c7');
 for(let i=0;i<9;i++){
 const a=i*tau/8,r=i===0?0:.62,geo=new T.IcosahedronGeometry(i===0?.72:.48+rnd()*.17,1);
 geo.translate(r*sin(a),r*cos(a),i===0?.16:rnd()*.71-.29);
 const ps=geo.attributes.position,cs=new Float32Array(ps.count*3);
 for(let j=0;j<ps.count;j++){const shade=clip((Math.hypot(ps.getX(j),ps.getY(j))-.13)*1.4);yellow.clone().lerp(white,shade).toArray(cs,3*j)}
 geo.setAttribute('color',new T.BufferAttribute(cs,3));pieces.push(geo)
 }return mergeGeometries(pieces)
}
const popGeo=popcornModel(),popMat=mat(0xffffff,{vertexColors:true}),bucket=group(root,0,-.84,1.25);
const paper=texture((c,n)=>{c.fillStyle='#ffeed9';c.fillRect(0,0,n,n);c.fillStyle='#ed3d30';for(let i=0;i<6;i++)c.fillRect(i*n/6,0,n/12,n)});
mesh(bucket,new T.CylinderGeometry(.51,.37,.79,60),mat(0xffffff,{map:paper}));
mesh(bucket,new T.TorusGeometry(.506,.034,10,48),mat(0xffeedf),0,.398,0).rotation.x=Math.PI/2;
function corn(parent,x,y,z,r){let a=mesh(parent,popGeo,popMat,x,y,z);a.scale.setScalar(r);a.rotation.set(rnd()*3,rnd()*3,rnd()*3);return a}
for(let i=0;i<24;i++){let a=i*2.4,r=.43*Math.sqrt(i/24);corn(bucket,r*cos(a),.4+(.45-r)*.51+rnd()*.07,r*sin(a),.103+rnd()*.031)}
const crumb=corn(orange.body,-.08,1.76,.5,.157),thrown=corn(root,0,0,2,.168),bits=Array.from({length:6},()=>corn(root,0,0,2,.088));
const extras=[corn(root,.1,1.38,1.55,.128),corn(root,.52,1.1,1.7,.101),corn(root,.18,.85,1.9,.064)];const shadowBucket=shade(0,-1.56,1.1,.26);
const elapsed=()=>performance.now()/1000;
let now=elapsed(),mode='home',then=now,boop=-99,enter=-99,pop=-99,receiver=1,hit=0,scored=true,mouse={x:0,y:0,until:-9},sound=false,ac,raf,paused=false,filmTime=0,prior=now;
const icon='<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round"><path d="M3 12H20M14 5l7 7-7 7"/></svg>',play='<svg viewBox="0 0 16 16"><path d="m3 1 12 7-12 7z" fill="currentColor"/></svg>';
$('#sun').innerHTML=Array.from({length:15},(_,i)=>'<path d="M0 -46V46" stroke="currentColor" stroke-width="4" transform="rotate('+i*12+')"/>').join('');
function tone(a=380,b=760,len=.14,delay=0){
 if(!sound||!ac)return;const o=ac.createOscillator(),g=ac.createGain(),t=ac.currentTime+delay;
 o.type='sine';o.frequency.setValueAtTime(a,t);o.frequency.exponentialRampToValueAtTime(b,t+len);
 g.gain.setValueAtTime(.0001,t);g.gain.exponentialRampToValueAtTime(.06,t+.012);g.gain.exponentialRampToValueAtTime(.0001,t+len);o.connect(g).connect(ac.destination);o.start(t);o.stop(t+len+.02)
}
$('#sound').onclick=()=>{sound=!sound;if(sound){ac??=new AudioContext();ac.resume();tone()}$('#sound').setAttribute('aria-pressed',sound);$('#sound').setAttribute('aria-label',sound?'关闭音效':'开启音效');$('#waves').setAttribute('d',sound?'M16 9Q19 12 16 15M19 6Q25 12 19 18':'m16 10 5 5m0-5-5 5')};
function burst(isHeart=false,x=50){
 if(reduced)return;
 for(let i=0;i<7;i++){const a=document.createElement('i');a.textContent=isHeart&&i%2?'♥':'✦';a.style.cssText='left:'+x+'%;--x:'+(i-3)*19+'px;--y:'+(-38-Math.random()*58)+'px;--r:'+(i-3)*16+'deg;color:'+['#fa4b40','#ff8b11','#7226d2'][i%3]+';font-size:'+(14+Math.random()*15)+'px';$('#burst').append(a);a.onanimationend=()=>a.remove()}
}
let lastBurst=-99;
function throwCorn(k){if(now-pop<.82)return;pop=now;receiver=k;scored=false;tone(250,810,.19)}
const point=e=>{let b=stage.getBoundingClientRect();mouse={x:((e.clientX-b.left)/b.width-.5)*6.4,y:(.5-(e.clientY-b.top)/b.height)*4.604,until:now+1.7}};
stage.onpointermove=point;stage.onpointerdown=e=>{if(!e.target.closest('button')){point(e);stage.setPointerCapture(e.pointerId)}};
let cw=0,ch=0;
function draw(t){
 now=t;const dt=Math.min(.08,now-prior);prior=now;
 let night=mode==='dark'||mode==='projector',wait=mode==='waiting',snack=mode==='snack',p=now-pop;
 
 if(!scored&&p>=.81){scored=true;hit++;$('#count').textContent=String(hit).padStart(2,'0');burst(false,receiver?68:34);tone(600,230,.11);tone(870,990,.13,.085)}
 if(boop!==lastBurst&&t-boop>.33&&t-boop<.62&&!wait){lastBurst=boop;burst(true)}
 if(!renderer||!stage.offsetWidth)return;
 const width=stage.offsetWidth,height=stage.offsetHeight;if(cw!==width||ch!==height){cw=width;ch=height;const k=Math.min(2,1100/width,devicePixelRatio);renderer.setSize(Math.round(width*k),Math.round(height*k),false)}
 const puzzled=has('failed guestfail unavailable gtimeout interrupted unsupported taken noaccess missing bad offline expired late media timeout moved unconfirmed'),sleepy=has('parking parked gpause queue ended'),a=(reduced||proof)?1:t,age=t-then,d=reduced?99:t-boop;
 const bop=sin(Math.PI*clip(d/.72))**2,land=sin(Math.PI*clip((d-.27)/.48))**2;
 const joined=wait?0:reduced?1:ease((t-enter)/.57),hop=sin(Math.PI*clip((t-enter)/.6))*.73;
 extras.forEach((b,i)=>{b.visible=mode==='home'&&d>.95;b.position.y=1.41-.24*i+.16*sin(2.4*a-i*.65);b.position.x=.18+.22*i+.06*sin(a*2+i);b.rotation.z=a*.63+i});const flight=clip(p/.82),arc=4*flight*(1-flight),target=receiver?.98:-1.01;
 let pos=V(target*flight,-.26+arc*1.98+flight*(receiver?-.35:.10),2.05);
 thrown.visible=snack&&p<.82&&!reduced;thrown.position.copy(pos);thrown.scale.setScalar(.157*(1-smooth((flight-.87)/.13)));thrown.rotation.x=p*8;thrown.rotation.z=p*9;
 bits.forEach((b,i)=>{let u=clip((d-.19-i*.043)/.74);b.visible=!wait&&u>0&&u<1;b.position.set((i%2?1:-1)*(.12+.17*i)*sin(Math.PI*u),-.24+(1.1+(i%3)*.32)*4*u*(1-u),2.13);b.rotation.x=u*6});
 hemi.intensity=night?1:1.56;key.intensity=night?1.5:2.35;rim.intensity=night?3.2:2;rim.color.set(night?0xb49fff:0xfff6db);key.color.set(night?0x9ebdff:0xfff5e9);
 for(const f of [orange,purple]){
  const k=f.k,s=k?-1:1,chew=snack&&receiver===k?sin(Math.PI*clip((p-.78)/.24)):0;
  const bounce=sin(a*2.3+k*.62)*.018;
  let lean=bop*(k?.21:.18);
  f.pivot.visible=!k||!wait;
  const x=k?1.11+(1-joined)*3.6-lean:-1.135+(wait?.12:0)+lean;
  const bottom=-1.66+f.height*.88+(k?hop:0)+(.086*bop-.047*land)+.05*chew;
  f.pivot.position.set(x,bottom,k?-.14:0);f.body.position.y=bounce;
  f.body.rotation.z=-s*(.055+.16*bop+.026*sin(a*1.5+k))-chew*.065;
  f.body.scale.y=1+bounce*.75-.044*land+.031*chew;
  f.face.rotation.z=s*((puzzled?-.24:.24)+.13*bop+.038*sin(a*1.7));
  const look=thrown.visible?pos:!reduced&&mouse.until>t?mouse:puzzled?V(k?-1.3:1.3,1.05,0):sleepy?V(.1,-1,0):night?V(0,3.3,0):wait?V(1.24,.25,0):V(.15,1.46+.2*sin(a*2.4),0);
  const dx=look.x-x,dy=look.y-bottom-.37;
  f.face.position.x=Math.tanh(dx)*.135;f.face.rotation.y=Math.tanh(dx)*.15;
  for(const {pivot,gaze,lid} of f.eyes){gaze.rotation.y=Math.tanh(dx*.71)*.4;gaze.rotation.x=-Math.tanh(dy*.91)*.52;
   let blink=(reduced||proof)?0:Math.pow(Math.max(0,cos(a*1.68+k*1.41+.12)),490);
   pivot.scale.y=Math.max(.09,(sleepy?.52:1)-.91*blink-.51*chew-.42*land);gaze.visible=pivot.scale.y>.36;lid.visible=sleepy;pivot.visible=!sleepy}
  f.mouth.scale.y=(.8+.13*sin(a*2+k)+.37*bop)*(1-.88*chew)*(wait?.45:night?.64:1);
  f.mouth.scale.x=puzzled?.48:1+.15*land;if(puzzled||sleepy){f.mouth.scale.y=sleepy?.54:.36;f.mouth.scale.x=sleepy?.42:.53};f.mouth.rotation.z=puzzled?Math.PI:0;
  f.arm.rotation.z=s*((k?-.11:-.29)+.13*bop+.12*arc*(snack?1:0)+.04*sin(a*2.3+k));f.arm.position.z=1.66;f.arm.rotation.y=-s*.28;
 }
 shadowB.visible=!wait;shadowB.position.x=purple.pivot.position.x;shadowB.material.opacity=1-hop*.78;
 bucket.position.set(wait?-.38:0,-1.02+.04*sin(a*2.3)+.14*bop+(snack?.11*arc:0),1.35);bucket.rotation.x=.23;bucket.rotation.z=.046*sin(a*1.9)+.13*bop;
 crumb.position.y=1.77+.024*cos(a*2)+bop*.26;crumb.rotation.z=sin(a*.9)*.15;
 renderer.render(scene,cam)
}
function frame(ms){if(!document.hidden&&ms/1000-prior>=(reduced?.12:.031))draw(ms/1000);raf=requestAnimationFrame(frame)}
