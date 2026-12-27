#version 300 es
precision mediump float;
in vec4 vRing;
out vec4 field;
void main(){
  vec2 p=(gl_PointCoord-.5)*vRing.xy;
  float fade=vRing.z;
  if(vRing.w < -1.5) {
    float w=max(0.,1.-dot(p,p)*.52);
    field=vec4(0.,0.,w*w*fade,0.);
  }else if(vRing.w < -.5) {
    field = vec4(0., max(0.,1.-dot(p,p)*.52)*fade,0.,0.);
  }else{
    p.x *= 1.-vRing.w*min(.4,p.y*.29);
    p.x += .065*sin(3.7*p.y+vRing.w*3.6)*p.y;
    float f=max(0.,1.-dot(p,p)*.536);
    field=vec4(f*f*.86*fade,0.,0.,0.);
  }
}
