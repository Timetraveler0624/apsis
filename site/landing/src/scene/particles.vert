#version 300 es
precision highp float;
layout(location=0) in vec4 aSeed;
uniform vec2 uRes;
uniform vec3 uBall;
uniform vec4 uPath;
uniform vec4 uClock;
uniform vec2 uEye;
uniform float uDensity;
out vec4 vTint;

const vec3 gold = vec3(1.,.743,.45);
const vec3 blue = vec3(.66,.83,1.);
mat2 rotate(float a){ float c=cos(a),s=sin(a);return mat2(c,s,-s,c); }
void main(){
  vec2 pos;
  float alpha;
  float radius;
  vec3 color;
  float t = uClock.y;
  float diameter;
  if(aSeed.w<0.){
    float z=-aSeed.w;
    vec2 off = (uEye*9.+vec2(t*.48,-t*.25))*z;
    pos = fract(aSeed.xy + off/uRes)*uRes;
    pos = mix(pos,uBall.xy, -uClock.z*(.14+z*.33));
    float dist = length(pos-uBall.xy)/uBall.z;
    float clear = mix(smoothstep(.997,1.007,dist),1.,uClock.w);
    alpha = (.05+.49*aSeed.z)*(.82+.18*sin(z*150.+t*.73))*clear;
    alpha *= (.16+.84*smoothstep(.19,.7,pos.x/uRes.x))*(.55+.45*smoothstep(.09,.73,pos.y/uRes.y));
    alpha *= 1.+uClock.z;
    diameter = (1.+1.5*z+1.4*aSeed.z)*uDensity;
    color = mix(blue,gold,smoothstep(.73,.99,z));
  } else {
    float r = aSeed.x;
    float theta = aSeed.y+t*.041*pow(1.984/r,1.5);
    float b = uPath.y;
    float wobble = aSeed.z;
    vec2 p = vec2(r*(cos(theta)+uPath.z),r*b*sin(theta)+wobble);
    float depth = -sin(theta);
    float visible = depth>0.?1.:smoothstep(.994,1.005,length(p));
    float sparkle = .6+.4*pow(.5+.5*cos(aSeed.x*400.+aSeed.y*81.+t*1.43),5.);
    vec2 off = rotate(uPath.x)*p;
    pos = uBall.xy+off*uBall.z;
    color = mix(blue,gold,clamp(.59+.53*depth+wobble,0.,1.));
    alpha = (.18+.88*aSeed.w)*visible*sparkle*(1.-uClock.w);
    diameter = (.88+2.7*aSeed.w+.36*depth)*uDensity;
    alpha *= .79+.21*depth;
  }
  gl_Position = vec4(pos/uRes*2.-1.,0.,1.);
  gl_PointSize = max(1.5,diameter);
  vTint = vec4(color,alpha*min(1.,diameter*.7));
}
