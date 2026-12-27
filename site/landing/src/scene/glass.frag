#version 300 es
precision highp float;
in vec2 vUV;
uniform sampler2D uView;
uniform sampler2D uRain;
uniform sampler2D uCity;
uniform vec3 uBall;
uniform vec2 uRes;
uniform float uDensity;
uniform float uWet;
out vec4 frag;

vec3 pointLight(vec2 v,vec2 p,vec3 c){
  vec2 offset=p-v;
  return c*exp(-dot(offset,offset)*31.);
}

void main(){
  vec2 h=texture(uRain,vUV).rg;
  vec3 dry=texture(uView,vUV).rgb;
  vec2 slope=vec2(dFdx(h.r),dFdy(h.r));
  float dist=length(gl_FragCoord.xy-uBall.xy)/uBall.z;
  float clear = smoothstep(.9,1.75,dist);
  float side = smoothstep(.13,.52,vUV.x);
  float weight = uWet * (.43+.57*side) * (.13+.87*clear);
  float threshold = .113;
  float water=smoothstep(threshold*.68,threshold+.047,h.r);
  vec3 result=dry;
  if(water>0.){
    float r=sqrt(max(0.,1.-sqrt(h.r/.86)));
    vec2 n=-slope/sqrt(max(1.e-7,dot(slope,slope)))*r;
    vec2 shift = (vec2(.014,.028)-n*.176)*vec2(uRes.y/uRes.x,1.);
    vec3 refraction = texture(uView, vUV+shift).rgb;
    // A second, farther plane puts the skyline upside down in each bead.
    vec2 fieldUV=.5+vec2(-.49*n.x,-.68*n.y)+.31*(vUV-.5);
    vec3 lamp = textureLod(uCity,fieldUV,3.1).rgb;
    float rim=smoothstep(.55,.845,r);
    float gather=clamp(.6-n.y,0.,1.);
    vec3 bead=dry*.16+refraction*.44+lamp*(.38+.63*gather);
    bead *= 1.-.54*rim;
    bead += pointLight(n,vec2(-.24,.54),vec3(.55,.662,.82));
    bead += pointLight(n,vec2(.33,-.49),vec3(.245,.278,.31));
    bead += vec3(.125,.167,.22)*smoothstep(.59,.81,r)*gather;
    float micro=clamp(length(slope)*uDensity*2.2,0.,1.);
    result=mix(dry,bead,clamp(water*(1.-h.g)*weight*(.91-.38*micro),0.,1.));
  }
  frag=vec4(result,1.);
}
