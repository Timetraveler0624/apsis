#version 300 es
precision highp float;
in vec2 vUV;
uniform sampler2D uLattice;
uniform sampler2D uCity;
uniform sampler2D uTerrain;
uniform sampler2D uBlur;
uniform sampler2D uCoaches;
uniform sampler2D uTraces;
uniform float uGlass;
uniform vec4 uRail;    // centre, direction, intensity, headlamp
uniform vec4 uDeck;    // abscissa, altitude and curve of the elevated track
uniform vec4 uCrossing;
uniform vec2 uRes;
uniform vec3 uBall;    // x,y (bottom origin), radius. All in canvas pixels.
uniform vec4 uPath;    // tilt, opening, eccentricity, eccentric anomaly
uniform vec4 uClock;   // spin, elapsed, phase through glass, interior
uniform vec2 uEye;
uniform float uLift;
uniform vec2 uStyle;
out vec4 frag;

const float PI = 3.14159265;
const vec3 moonlight = vec3(.64,.802,1.);
const vec3 sun = vec3(1.,.701,.41);
const vec3 pearl = vec3(1.,.87,.703);
const vec3 light = vec3(-.669,.655,-.352);
mat2 rotate(float a) { float c=cos(a), s=sin(a); return mat2(c,s,-s,c); }
float sat(float f) {return clamp(f,0.,1.);}
float sq(float a){return a*a;}
float gauss(float d,float r){return exp(-sq(d/r));}
vec2 diskUV(vec2 uv){
  float a = uRes.x/uRes.y*9./16.;
  vec2 crop = vec2(min(1.,a),min(1.,1./a));
  return (uv-.5)*crop*.973+.5 +uEye*vec2(.008,.006)-vec2(0.,uLift);
}
vec2 sphereUV(vec3 p){
  return vec2(atan(p.x,p.z)*.15915494+.5, asin(clamp(p.y,-.99999,.99999))*.31830988+.5);
}
vec3 film(vec3 x){
  vec3 excess=max(x-.74,0.);
  return min(x,.74) + .26*(1.-exp(-excess*3.846));
}
float wisps(vec2 p){
  float f = 0., w = .46;
  mat2 basis = mat2(.8,.6,-.6,.8);
  for(int i=0;i<5;i++){
    f += w*textureLod(uLattice,p/256.,0.).r;
    p = basis*p*2.11 + 26.;
    w *= .54;
  }
  return f;
}
// Small practical lights remain behind the refraction and the planet.
// The crossing uses city UVs so it stays on its bridge under parallax.
vec3 eveningService(vec3 col,vec2 uv,float focus,float depth) {
  vec2 tc=vec2(uv.x,1.-uv.y);
  float dx=tc.x-uDeck.x;
  float deck=uDeck.y+dx*(uDeck.z+dx*uDeck.w);
  float y=tc.y-deck+.00465;
  float viewport=smoothstep(uCrossing.x-.009,uCrossing.x+.019,tc.x)*
       (1.-smoothstep(uCrossing.y-.025,uCrossing.y+.002,tc.x));
  float intensity=uRail.z*depth*viewport;
  if(intensity>.001 && abs(y)<uCrossing.w*.5){
    vec2 at=vec2((tc.x-uRail.x)*uRail.y/uCrossing.z,-y/uCrossing.w);
    if(abs(at.x)<.5){
      float lod=max(0.,log2(216.*min(1.,uRes.x/uRes.y*9./16.) / (uRes.y*uCrossing.w)));
      float diffusion=mix(1.,0.,focus);
      vec4 car=textureLod(uCoaches,at+.5,lod+diffusion);
      vec3 lamp=vec3(1.,.695,.374)*gauss(tc.x-uRail.w,.0048)*gauss(y,.008);
      vec3 streak=vec3(1.,.737,.493)*gauss(tc.x-uRail.w,.013)*gauss(y,.0012);
      vec3 reflected=vec3(.47,.251,.113)*gauss(tc.x-uRail.w,.009)*gauss(y-.0075,.0021);
      float strength=intensity*(.77+focus*.23);
      col=col*(1.-car.a*strength)+strength*(car.rgb*1.28+.46*lamp+.25*streak+.27*reflected);
    }
  }
  return col;
}
vec3 beyond(vec2 uv,vec2 p){
  vec2 tc = diskUV(uv);
  vec3 sharp = textureLod(uCity,tc,2.15).rgb;
  vec3 b = textureLod(uBlur,tc,.45).rgb;
  vec3 city = mix(b,sharp, .14+.34*smoothstep(.22,.83,uv.y));
  float r = length(p);
  float t = uClock.y*.017;
  vec2 q=rotate(-.35)*p*vec2(.84,1.44)+vec2(5.,-2.)+t;
  float clouds = wisps(q);
  float nebula = max(0.,(clouds-.29))*(1.-smoothstep(.5,4.,r));
  vec3 night = vec3(.047,.083,.132) + moonlight*(.14*clouds+.19*nebula);
  night += moonlight*.095*gauss(r-1.,.63);
  float ground = 1.-smoothstep(.02,.85,uv.y);
  vec3 c = mix(night, city*vec3(.81,.84,.87)+vec3(.02,.039,.058), .20+.68*ground);
  // Low valley mist catches the last cool blue of the sky.
  c += vec3(.041,.087,.13)*gauss(uv.y-.32,.22)*smoothstep(0.,.6,uv.x);
  c = mix(c, night*.69, uClock.z*.94);
  c *= .78+.27*smoothstep(-.1,.68,uv.x);
  c *= .86+.14*smoothstep(.0,.26,uv.y);
  if(uStyle.x>.1 && uStyle.x<2.5){
    bool amber=uStyle.x<1.5;
    vec3 firmament=amber?mix(vec3(.99,.54,.31),vec3(.17,.215,.36),smoothstep(.22,.97,uv.y)):
                         mix(vec3(.51,.68,.76),vec3(.114,.207,.32),uv.y);
    vec3 shadow=amber?vec3(.16,.085,.075):vec3(.05,.141,.203);
    vec3 full=textureLod(uCity,tc,.9).rgb;
    c=mix(city,full,.78)*.84+shadow*.27;
    c=mix(c,(firmament*.88+vec3(.048,.057,.09)*clouds),smoothstep(.22,.93,uv.y)*.48);
    c*=.35+.69*smoothstep(.05,.68,uv.x);
    c*=.83+.17*smoothstep(.15,.43,uv.y);
  }
  if(uStyle.x>2.5){
    bool evening = uStyle.x<3.5;
    vec3 colorSky= evening ? vec3(.42,.254,.25) : vec3(.17,.312,.386);
    vec3 colorShift=evening?vec3(1.04,.85,.83):vec3(.78,.92,1.);
    float veil = .42+.31*smoothstep(.0,.62,uv.x);
    vec3 tinted = (mix(city,sharp,.08)*colorShift+.07*night)*veil;
    tinted += (.065+.2*clouds)*colorSky;
    tinted += colorSky*(evening?.23:.135)*gauss(uv.y-.48,.24);
    tinted *= .68+.32*smoothstep(.06,.47,uv.y);
    c = mix(tinted,night*.71, uClock.z*.96);
  }
  float focus = smoothstep(.5,1.,uClock.w)*smoothstep(.09,.96,1.-uClock.z);
  // Recover just the optics behind the pane. Neither the planet nor a
  // passing carriage may be rubbed out by a fingertip on the glass.
  if(uGlass>.01 && uClock.z<.9){
    vec2 prints=texture(uTraces,uv).gb;
    float touch=smoothstep(.03,.89,prints.x)*.85;
    float warmth=smoothstep(.01,.93,prints.y)*.205;
    float side=.45+.55*smoothstep(.06,.48,uv.x);
    float openGlass=max(touch,warmth)*side*(.48+.52*uGlass);
    focus=max(focus,openGlass*(1.-smoothstep(.08,.9,uClock.z)));
  }
  if(focus>.0){
    vec3 here = textureLod(uCity,tc,.64).rgb;
    vec3 tint=uStyle.x>3.5 ? vec3(.70,.83,.97) : vec3(.96,.98,1.);
    vec3 neon = .019 + tint * here * (.87+.22*smoothstep(.65,1.,max(here.r,here.b)));
    c = mix(c, neon, focus*(.84+.16*smoothstep(.5,1.,1.-uv.y)));
  }
  if(uClock.z<.95){
    float depth=1.-smoothstep(.02,.95,uClock.z);
    float quiet=uStyle.x==0.?1.:.51;
    // Only existing lit windows can brighten, in independent, slow groups.
    if(tc.y<.70){
      vec3 towers=textureLod(uCity,tc,mix(1.75,.67,focus)).rgb;
      vec2 district=floor(tc*vec2(109.,164.));
      float seed=textureLod(uLattice,district/256.,0.).g;
      float evening=pow(.5+.5*sin(uClock.y*(.41+.42*seed)+seed*95.),3.);
      float busy=smoothstep(.04,.28,towers.r-b.r);
      float street=1.-smoothstep(.44,.493,tc.y);
      float facade=smoothstep(.24,.37,abs(tc.x-.51));
      float lamp=busy*max(street,facade)*smoothstep(.38,.76,towers.r)*smoothstep(.025,.20,towers.r-towers.b);
      c+=quiet*depth*vec3(.193,.125,.066)*lamp*evening;
    }
    c=eveningService(c,tc,focus,depth);
    if(uLift>0.)c=mix(vec3(.067,.118,.18),c,smoothstep(.0,.18,tc.y));
  }
  return c;
}
vec3 planet(vec2 p, float r, float px, float tilt){
  float z = sqrt(max(0.,1.-r*r));
  vec3 n = vec3(p,z);
  float ndl = dot(n, light);
  vec3 body = n;
  body.xy = rotate(-tilt)*body.xy;
  body.yz = rotate(-.20+.14*uEye.y)*body.yz;
  body.xz = rotate(uClock.x)*body.xz;
  vec2 uv = sphereUV(body);
  float lod = max(0.,log2(.31*1024.*px/max(z,.19)));
  vec4 geology = textureLod(uTerrain,uv,lod);
  vec4 near = textureLod(uTerrain,uv+vec2(-.00054,.00089),lod);
  float relief = dot(geology.rgb-near.rgb,vec3(.75,.2,1.4));
  float roughness = geology.g;
  float land = smoothstep(.08,.3,geology.r);
  float day = smoothstep(-.14,.58,ndl);
  float grazed = smoothstep(-.21,.13,ndl);
  float ice = smoothstep(.40,.51,abs(uv.y-.5)+roughness*.12);
  vec3 ocean = vec3(.08,.195,.296) * (.46+roughness*1.33);
  vec3 dust = mix(vec3(.15,.243,.314),vec3(.54,.608,.68),geology.r);
  vec3 base = mix(ocean, dust, land);
  base = mix(base, vec3(.82,.88,.93), sat(geology.b*1.7+ice*.95));
  base += relief*.32;
  float shadow = .75+.25*smoothstep(-.02,.02,ndl+relief*.62);
  vec3 tone = mix(vec3(.58,.8,1.), vec3(1.04,1.,.94), day);
  vec3 outCol = base*(.155+.81*day*shadow)*tone;
  outCol += vec3(.025,.046,.075);
  float glint = pow(sat(dot(reflect(-light,n),vec3(0.,0.,1.))),26.);
  outCol += (1.-land*.92)*glint*vec3(.35,.39,.4)*(.23+roughness+.98*relief);
  // Pinpricks keep their warm hue as their surrounding surface enters night.
  float districts=textureLod(uLattice,uv*vec2(.97,.57),.0).r;
  float dwelling=.97+.125*sin(15.*districts+uClock.y*(.28+districts*.66));
  float inhabited = geology.a*(1.-.89*day)*(1.-.36*geology.b)*dwelling;
  float swath = textureLod(uTerrain,uv,lod+2.96).a;
  outCol += (inhabited*1.95+swath*.53)*mix(vec3(1.,.50,.19),pearl,geology.a);
  // An optically thick atmosphere at the terminator, then the interface
  // of a single drop. Fresnel reflection climbs sharply at grazing angles.
  vec3 reflected = reflect(vec3(0.,0.,-1.),n);
  vec2 lens = sphereUV(reflected);
  vec3 glass = textureLod(uBlur,vec2(fract(lens.x+.71+.09*uEye.x),1.-lens.y),.72).rgb;
  float fresnel = .022 + .978*pow(1.-z,4.8);
  outCol += glass*(.085+fresnel*.7);
  outCol += moonlight * pow(1.-z,2.4)*(.126+.56*grazed);
  outCol += vec3(.31,.58,.96)*(.11+.25*day)*pow(1.-z,1.85);
  outCol += mix(vec3(.463,.646,.88),vec3(1.,.886,.7),day)*gauss(r-.996,.0036+.88*px)*(.30+.66*grazed);
  outCol += moonlight * .22*gauss(r-.981,.005)*smoothstep(0.,.66,p.x-p.y);
  return outCol;
}

vec3 beacon(vec2 v, float size){
  vec2 a = v/size;
  float d=length(a);
  float core = 1.86*gauss(d,.84) + .57*gauss(d,1.42);
  float bloom = .42*gauss(d,3.)+.2*gauss(d,8.)+.12*gauss(d,17.);
  float rays = .42*gauss(a.x,9.)*gauss(a.y,.19) + .31*gauss(a.y,5.)*gauss(a.x,.2);
  return vec3(1.,.91,.72)*(core+rays)+sun*bloom;
}

void main(){
  vec2 p = (gl_FragCoord.xy-uBall.xy)/uBall.z;
  float px=1./uBall.z;
  float r=length(p);
  float tilt=uPath.x;
  float b=uPath.y;
  float e=uPath.z;
  float t=uPath.w;
  float a=1.984;
  vec2 q=rotate(-tilt)*p;
  vec2 u=vec2(q.x-a*e, q.y/b);
  float o=length(u);
  float ang=atan(u.y,u.x);
  // Screen-space distance to an eccentric inclined orbit.
  float arc = (o-a)*inversesqrt(1.+sq(u.y/max(o,.1))*(1./sq(b)-1.));
  vec2 m = a*vec2(cos(t)+e, b*sin(t));
  vec2 body = q-m;
  float front = 1.-smoothstep(-.002,.002,q.y);
  float present = 1.-smoothstep(1.-px,1.+px,r);
  float view = 1.-present*(1.-front);
  vec3 col = beyond(vUV,p);
  float amount = 1.-uClock.w;
  if(amount>.001){
    float facing = sat(dot(normalize(p),normalize(light.xy)));
    vec3 outer = moonlight*(.046+.26*facing)*exp(-max(r-1.,0.)*24.);
    outer += vec3(.36,.54,.81)*(.012+.159*facing)*exp(-max(r-1.,0.)*4.5);
    outer += pearl*gauss(length(p-normalize(light.xy)),.35)*.13;
    vec3 world=col+outer;
    if (r < 1.+px) world=mix(world,planet(p,r,px,tilt),present);
    float proximity = length(body);
    vec3 orbitColor = mix(moonlight,pearl,.21+.66*front);
    float lit = .33+.47*front + .40*gauss(ang-2.8,.39);
    float sharp = gauss(arc,.76*px+.00061);
    float soft = gauss(arc,.0067);
    float glancing = gauss(arc,.048);
    float trace = (sharp*.93+soft*.15+glancing*.056)*lit;
    float tail = uStyle.y*gauss(arc,.013)*gauss(proximity,.46)*.55;
    float inner = gauss(arc+.016,.56*px)*.17 + gauss(arc-.035,.58*px)*.11;
    world += orbitColor * (trace+inner+tail) * view;
    world += uStyle.y*view*sun*.13*gauss(proximity,.57);
    world += uStyle.y*beacon(rotate(tilt)*body,.021) * (1.-present*step(0.,sin(t)));
    if (uStyle.x>.1 && uStyle.x<2.5 && r<1.+px) {
      vec3 dusk = mix(vec3(1.,.74,.55),vec3(1.,.84,.77),p.y*.5+.5);
      vec3 dawn = vec3(.9,1.04,1.05);
      vec3 daylight = uStyle.x<1.5?dusk:dawn;
      world = mix(world,world*daylight+col*.18,present);
    }
    col = mix(col,world,amount);
  }
  float grain = textureLod(uLattice,gl_FragCoord.xy/256.,0.).b-.5;
  col = film(col) + .018*grain;
  frag=vec4(col,1.);
}
