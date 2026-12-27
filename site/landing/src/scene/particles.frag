#version 300 es
precision mediump float;
in vec4 vTint;
out vec4 frag;
void main(){
  vec2 p = gl_PointCoord-.5;
  float d = dot(p,p);
  frag = vec4(vTint.rgb,vTint.a * (exp(-17.*d)+.063*exp(-6.*d)));
}
