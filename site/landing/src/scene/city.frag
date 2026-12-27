#version 300 es
precision highp float;
in vec2 vUV;
uniform sampler2D uCity;
out vec4 frag;
void main(){
  // Defocus in linear light. High-energy windows spread their light into
  // discs. This pass runs once, not once per frame.
  vec3 acc=vec3(0.);
  float sum=0.;
  vec2 dir=vec2(.91,.4146);
  for(int i=0;i<56;i++){
    float f=(float(i)+.5)/56.;
    vec2 c = vUV+dir*sqrt(f)*vec2(.005,.0088889);
    vec3 col = textureLod(uCity,c,2.21).rgb;
    float w = .95+.5*f;
    col *= (1.+3.6*pow(max(col.r,col.b),5.));
    acc += col*col*w;
    sum+=w;
    dir = mat2(-.737369,.67549,-.67549,-.737369)*dir;
  }
  vec3 b=sqrt(acc/sum);
  frag=vec4(b/(1.+.49*max(b.r-.45,0.)),1.);
}
