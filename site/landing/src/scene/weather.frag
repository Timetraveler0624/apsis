#version 300 es
precision highp float;
in vec2 vUV;
uniform sampler2D uLattice;
out vec4 surface;

// Precompute a seamless map in solid coordinates. The meridian and the two
// polar regions are shared by diffuse, shallow relief, vapour and lights.
float n(vec3 p){
  vec3 cell = floor(p), f = fract(p);
  f = f * f * (3. - 2.*f);
  vec2 q = cell.xy + vec2(37.,17.)*cell.z + f.xy;
  vec2 z = textureLod(uLattice, (q+.5)/256., 0.).rg;
  return mix(z.x,z.y,f.z)*2. - 1.;
}
const mat3 turn = mat3(.8, .0, .6, .36, .8, -.48, -.48, .6, .64);
float fbm(vec3 p, int octaves, float persistence){
  float f=0., amp=.62;
  for(int i=0;i<11;i++){
    if(i>=octaves) break;
    f += amp*n(p);
    amp *= persistence;
    p = turn * p * 2.03 + vec3(1.6,13.,-6.1);
  }
  return f;
}
vec3 bend(vec3 p){
  return vec3(fbm(p,5,.47),fbm(p+27.47,5,.49),fbm(p-17.16,5,.5));
}
void main(){
  vec2 a = (vUV - .5)*vec2(6.2831853,3.1415927);
  vec3 s = vec3(sin(a.x)*cos(a.y), sin(a.y), cos(a.x)*cos(a.y));
  vec3 domain = 2.75*s + vec3(.64,5.12,-2.4);
  vec3 w = bend(domain);
  vec3 p = domain + w * .49;
  float continent = fbm(p,10,.58);
  float rock = fbm(7.*p,8,.64);
  float ridge = abs(fbm(p*2.+.3*w,9,.54));
  float land = smoothstep(-.04,.15,continent+.13*rock);
  float height = .24*land + land * (.28*continent+.3*rock+.13/(.21+ridge));
  // Sheared streams at different latitudes, with smaller eddies along boundaries.
  vec3 q = s * vec3(2.8,5.0,2.8) + 4.3;
  vec3 curl = bend(q*.84);
  q += .96*curl + .24*bend(q*2.+1.3*curl);
  float air = fbm(q,9,.56);
  float cloud = smoothstep(-.1,.56,air+fbm(q*5.,6,.64)*.32);
  cloud *= (.66 + .55*fbm(s*54.5,6,.62));
  // Chains of settlements follow fractured shores. A high frequency threshold
  // breaks them into aggregates with irregular pockets of uninhabited land.
  float fringe = exp(-abs(continent-.07)*16.);
  float network = exp(-abs(rock-.012)*23.)*.38 + .28*exp(-ridge*38.);
  float activity = smoothstep(-.33,.32,fbm(s*9.5-6.,7,.62));
  float lights = (fringe+network) * activity * smoothstep(.18,.72, n(s*321.) + n(s*105.)*.45);
  surface = vec4(clamp(height,0.,1.),clamp(.42+.7*rock+.25*continent,0.,1.),cloud,clamp(1.55*lights,0.,1.));
}
