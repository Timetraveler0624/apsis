#version 300 es
precision highp float;
layout(location=0) in vec4 aPosition;
layout(location=1) in vec2 aLife;
uniform vec2 uResolution;
out vec4 vRing;
void main(){
  vec2 p = aPosition.xy/uResolution;
  vec2 s = abs(aPosition.zw);
  float side = 2.8*max(s.x,s.y);
  gl_Position=vec4(2.*p.x-1.,1.-2.*p.y,0.,1.);
  gl_PointSize = max(1.5,side);
  vRing = vec4(side/s,aLife);
}
