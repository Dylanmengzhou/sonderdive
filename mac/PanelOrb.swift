import AppKit
import WebKit

/// Local, transparent renderer. Mouse tracking and dragging belong to PanelSurface.
@MainActor final class PanelOrb: NSView, WKNavigationDelegate {
  // Refract the actual layers behind the window, in the compositor's own frame.
  // These Core Animation interfaces are not public API. Keep the plain transparent
  // renderer on systems where the backing layer or the filter isn't available.
  private static let lensDiameter: CGFloat = 46
  private static func makeLens(in space: CGColorSpace) -> CALayer? {
    let create = NSSelectorFromString("filterWithType:")
    guard #available(macOS 26, *),
      let type = NSClassFromString("CABackdropLayer") as? CALayer.Type,
      type.instancesRespond(to: NSSelectorFromString("setWindowServerAware:")),
      type.instancesRespond(to: NSSelectorFromString("setScale:")),
      let factory = NSClassFromString("CAFilter") as? NSObject.Type,
      factory.responds(to: create),
      let filter = factory.perform(create, with: "displacementMap")?.takeUnretainedValue() as? NSObject,
      filter.responds(to: NSSelectorFromString("inputKeys")),
      let keys = filter.value(forKey: "inputKeys") as? [String],
      Set(["inputMaskImage", "inputOffset", "inputAmount"]).isSubset(of: keys),
      let map = radialMap(in: space)
    else { return nil }
    filter.setValue(map, forKey: "inputMaskImage")
    filter.setValue(NSValue(point: NSPoint(x: 0.5, y: 0.5)), forKey: "inputOffset")
    // Sample half the radius near the centre for roughly 2× magnification.
    filter.setValue(-lensDiameter * 0.5, forKey: "inputAmount")
    let lens = type.init()
    lens.setValue(true, forKey: "windowServerAware")
    lens.setValue(1.0, forKey: "scale")
    lens.name = "TerraWaterLens"
    lens.bounds = CGRect(x: 0, y: 0, width: lensDiameter, height: lensDiameter)
    lens.cornerRadius = lensDiameter / 2
    lens.masksToBounds = true
    lens.filters = [filter]
    return lens
  }

  // R and G encode signed X/Y displacement about 0.5; blue is the filter weight.
  // Ease to the unmodified desktop before the edge of the water highlight.
  private static func radialMap(in space: CGColorSpace) -> CGImage? {
    let n = 128
    guard let ctx = CGContext(data: nil, width: n, height: n, bitsPerComponent: 8,
      bytesPerRow: n * 4, space: space,
      bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue),
      let bytes = ctx.data?.assumingMemoryBound(to: UInt8.self) else { return nil }
    for y in 0..<n {
      let v = (Double(y) + 0.5) / Double(n) - 0.5
      for x in 0..<n {
        let u = (Double(x) + 0.5) / Double(n) - 0.5
        let r2 = 4 * (u * u + v * v)
        let weight = max(0, 1 - r2 * r2)
        let offset = 4 * (y * n + x)
        bytes[offset] = UInt8((127.5 + 255 * u * weight).rounded())
        bytes[offset + 1] = UInt8((127.5 - 255 * v * weight).rounded())
        bytes[offset + 2] = UInt8((255 * min(1, weight * 3)).rounded())
        bytes[offset + 3] = 255
      }
    }
    return ctx.makeImage()
  }
  private var lens: CALayer?
  private let water = WKWebView(frame: .zero, configuration: {
    let configuration = WKWebViewConfiguration()
    configuration.websiteDataStore = .nonPersistent()
    return configuration
  }())
  var onPress: (() -> Void)?
  override func accessibilityPerformPress() -> Bool {
    guard let onPress else { return false }
    onPress()
    return true
  }
  private var ready = false
  private var live = false
  private var lastLevel = 0.0
  private var peak = SIMD3<Double>.zero
  override init(frame: NSRect) {
    super.init(frame: frame)
    water.setValue(false, forKey: "drawsBackground")
    water.underPageBackgroundColor = .clear
    water.navigationDelegate = self
    wantsLayer = true
    layerUsesCoreImageFilters = false
    NSWorkspace.shared.notificationCenter.addObserver(
      self, selector: #selector(spaceChanged), name: NSWorkspace.activeSpaceDidChangeNotification,
      object: nil)
    addSubview(water)
    water.loadHTMLString(Self.document, baseURL: nil)
    setAccessibilityElement(true)
    setAccessibilityRole(.button)
  }
  required init?(coder: NSCoder) { nil }
  override func hitTest(_ point: NSPoint) -> NSView? { nil }
  override func viewDidMoveToWindow() { super.viewDidMoveToWindow(); bindLens() }
  override func viewDidChangeBackingProperties() {
    super.viewDidChangeBackingProperties()
    bindLens()
  }
  @objc private func spaceChanged() {
    // Rebind the system backdrop even when the WebGL animation is paused.
    bindLens()
    if !live { refresh() }
  }
  private func bindLens() {
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    defer { CATransaction.commit() }
    lens?.removeFromSuperlayer()
    lens = nil
    guard let window, let layer else { return }
    // Mask channels are coordinates. Converting a generic RGB map to the
    // display profile would mix X and Y and skew the magnified text.
    let space = window.screen?.colorSpace?.cgColorSpace ?? CGColorSpaceCreateDeviceRGB()
    guard let next = Self.makeLens(in: space) else { return }
    next.position = CGPoint(x: bounds.midX, y: bounds.midY)
    layer.insertSublayer(next, at: 0)
    lens = next
  }
  override func layout() {
    super.layout()
    lens?.position = CGPoint(x: bounds.midX, y: bounds.midY)
    water.frame = bounds.insetBy(dx: -14, dy: -14)
  }
  func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
    ready = true
    refresh()
  }
  func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
    ready = false
    water.loadHTMLString(Self.document, baseURL: nil)
  }
  override func viewDidHide() { super.viewDidHide(); refresh() }
  override func viewDidUnhide() { super.viewDidUnhide(); bindLens(); refresh() }
  func setState(listening: Bool, working: Bool, hovered: Bool, blocked: Bool) {
    // Fading the backdrop itself would superimpose the unmagnified text.
    water.alphaValue = blocked ? 0.55 : hovered ? 1 : 0.96
    let active = (listening || working) && !blocked
    if live != active {
      live = active
      peak = .zero
      refresh()
    }
  }
  private func refresh() {
    guard ready else { return }
    let visible = !isHiddenOrHasHiddenAncestor
    water.evaluateJavaScript("window.waterState?.(\(visible),\(live))")
  }
  func audioLevel(_ bands: SIMD3<Double>) {
    guard ready, live, !isHiddenOrHasHiddenAncestor else { return }
    for i in 0..<3 { peak[i] = max(peak[i], bands[i]) }
    let now = ProcessInfo.processInfo.systemUptime
    guard now - lastLevel > 0.032 else { return }
    lastLevel = now
    water.evaluateJavaScript("window.waterLevel?.([\(peak.x),\(peak.y),\(peak.z)])")
    peak = .zero
  }
  private static let document = #"""
<!doctype html><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:">
<style>
body{margin:0;background:transparent;overflow:hidden}
canvas{width:100vw;height:100vh}
#fallback{position:absolute;inset:21%;border-radius:50%;box-shadow:inset 0 0 4px #305b7c66,inset 1px 1px 2px #ffffffb0;background:radial-gradient(ellipse at 30% 24%,#fff,transparent 12%)}
</style>
<div id="fallback"></div><canvas width="192" height="192" id="waterView"></canvas>
<script id="water" type="x-shader/x-fragment">#version 300 es
precision highp float;
uniform float t;
uniform vec3 sound;
uniform float size;
out vec4 pixel;
uniform vec4 drops[6];
uniform vec4 necks[6];
uniform int activeDrops;
float joinWater(float a,float b,float width){
  float w=max(width-abs(a-b),0.);
  return min(a,b)-.25*w*w/width;
}
uniform float displaced;
uniform vec3 phase;
uniform vec3 quadrature;
// Traveling capillary modes with zero mean displacement on the sphere.
float surface(vec3 p){
  float radius=length(p);
  vec3 n=p/max(.0001,radius);
  vec2 a=vec2(n.x,.92*n.y+.392*n.z);
  vec2 b=vec2(.8*n.x-.6*n.z,n.y);
  vec2 c=vec2(.6*n.x+.8*n.y,-.64*n.x+.48*n.y+.6*n.z);
  vec2 two=vec2(a.x*a.x-a.y*a.y,2.*a.x*a.y);
  vec2 three=vec2(b.x*(b.x*b.x-3.*b.y*b.y),b.y*(3.*b.x*b.x-b.y*b.y));
  vec2 pair=vec2(c.x*c.x-c.y*c.y,2.*c.x*c.y);
  vec2 four=vec2(pair.x*pair.x-pair.y*pair.y,2.*pair.x*pair.y);
  float wave=dot(two,vec2(phase.x,quadrature.x));
  wave+=dot(three,vec2(phase.y,quadrature.y));
  wave+=dot(four,vec2(phase.z,quadrature.z));
  wave+=(.013+.019*sound.y)*sin(4.8*n.z-1.82*t)*cos(4.6*n.x+2.*n.y-1.25*t);
  wave+=(.004+.005*sound.z)*sin(7.3*n.x+4.2*n.z-2.1*t)*sin(6.3*n.y+1.8*t);
  float volumeCorrection=dot(phase*phase+quadrature*quadrature,vec3(.30,.26,.23));
  float field=radius-.865+volumeCorrection-wave+displaced;
  for(int i=0;i<6;i++){
    if(i>=activeDrops)break;
    vec3 delta=p-drops[i].xyz;
    float r=drops[i].w;
    vec3 axis=necks[i].xyz;
    float pull=necks[i].w;
    float axial=dot(delta,axis);
    vec3 radial=delta-axial*axis;
    float stretch=1.+.42*pull;
    float small=length(vec2(length(radial)*sqrt(stretch),axial/stretch))-r;
    if(pull>.001){
      // The filament thins in the middle and flares at the two ends.
      float reach=.26;
      float along=clamp(-axial/reach,0.,1.);
      float waist=abs(2.*along-1.);
      float width=r*pull*(.35+.53*waist*waist);
      float filament=length(delta+axis*reach*along)-width+.06*(1.-pull);
      small=joinWater(small,filament,.44*r);
    }
    field=joinWater(field,small,r*(.68+.52*pull));
  }
  return field;
}
vec3 normalAt(vec3 p){
  vec2 e=vec2(.001,0);
  return normalize(vec3(surface(p+e.xyy)-surface(p-e.xyy),surface(p+e.yxy)-surface(p-e.yxy),surface(p+e.yyx)-surface(p-e.yyx)));
}
float spot(vec3 d,vec3 axis,float power){
  return pow(max(dot(d,normalize(axis)),0.),power);
}
// The rear field is also visible directly outside the water.
vec3 environment(vec3 d){
  float y=d.y+.13*d.x;
  float rear=smoothstep(.1,.86,-d.z);
  vec3 L=vec3(.004,.013,.023);
  L+=vec3(.046,.096,.14)*smoothstep(.13,.72,y);
  L+=vec3(.42,.54,.61)*smoothstep(.5,.94,y);
  L+=vec3(.15,.23,.28)*smoothstep(.55,.96,-y);
  L+=vec3(.09,.136,.165)*exp(-abs(y+.52)*16.);
  L+=rear*vec3(.28,.37,.4)*exp(-abs(y+.57)*85.);
  L+=rear*vec3(.5,.65,.71)*exp(-abs(y-.56)*40.);
  L+=vec3(.44,.64,.73)*spot(d,vec3(.87,-.27,-.5),21.);
  L+=vec3(1.1,1.27,1.4)*spot(d,vec3(-.83,.23,-.48),20.);
  L+=vec3(4.,5.,6.)*spot(d,vec3(.87,.27,.32),62.);
  L+=vec3(76.,84.,89.)*spot(d,vec3(.88,.31,.23),530.);
  L+=vec3(5.,7.,8.)*spot(d,vec3(-.8,-.52,.06),84.);
  float band=d.y-.71+.22*d.x;
  L+=vec3(11.,13.,14.)*exp(-band*band*810.-pow(abs(d.x+.39)*3.,4.))*smoothstep(.08,.42,d.z);
  L+=vec3(2.,2.5,3.)*spot(d,vec3(-.45,.75,.46),28.);
  L+=vec3(48.,50.,51.)*spot(d,vec3(-.72,.58,.37),600.);
  float rim=d.y+.34*d.x;
  L+=vec3(.52,.94,1.19)*exp(-abs(rim+.42)*48.)*rear;
  L+=vec3(.34,.72,.97)*exp(-abs(rim-.45)*58.)*rear;
  L+=vec3(2.,4.,5.)*spot(d,vec3(.7,-.38,-.9),32.);
  return L;
}
vec2 drift;
// WindowServer composites live content through the transparent water. Only
// light reflected from the environment belongs in this surface.
vec3 scene(vec3 ray){
  return ray.z>=-.001 ? environment(ray) : vec3(0.);
}
vec3 expose(vec3 light){
  return pow(clamp(light,0.,1.),vec3(1./2.2));
}
float fresnel(float ci,float ct,float eta){
  float rs=(eta*ci-ct)/max(.0001,eta*ci+ct);
  float rp=(ci-eta*ct)/max(.0001,ci+eta*ct);
  return .5*(rs*rs+rp*rp);
}
vec3 bubbles(vec3 color,vec3 p,vec3 ray,float distanceToBack){
  for(int i=0;i<9;i++){
    float k=float(i);
    vec3 center=vec3(.5*sin(13.52*k+.7),.47*cos(3.71*k),.29*sin(8.9*k));
    center+=vec3(.10*sin(t*.7+k),.105*sin(t*.54+k),.025*cos(t+k));
    vec3 delta=center-p;
    float depth=dot(delta,ray);
    if(depth<0.||depth>distanceToBack)continue;
    float radius=.005+.019*pow(.5+.5*cos(1.64*k),3.);
    vec3 offset=(ray*depth-delta)/radius;
    float r2=dot(offset,offset);
    if(r2>1.)continue;
    vec3 normal=offset-ray*sqrt(1.-r2);
    vec3 ref=reflect(ray,normal);
    vec3 air=environment(ref)*.35+vec3(.018,.04,.06);
    color=mix(color,air,smoothstep(.22,.58,r2));
    color+=vec3(4.)*spot(normal,vec3(-.39,.55,.77),23.);
  }
  return color;
}
vec3 exitPoint(vec3 start,vec3 d){
  float dist=.005;
  for(int i=0;i<36;i++){
    float inside=-surface(start+d*dist);
    if(inside<.0006)break;
    dist+=max(.002,.72*inside);
  }
  return start+d*dist;
}
void main(){
  vec2 uv=(gl_FragCoord.xy/size-.5)*3.04;
  drift=vec2(.046*sin(t*.71),.062*sin(t*.99));
  uv-=drift;
  vec3 eye=vec3(-drift,4.6), ray=normalize(vec3(uv+drift,-4.6));
  float dist=3.27;
  float gap=1.;
  for(int i=0;i<64;i++){
    gap=surface(eye+ray*dist);
    if(gap<.0004||dist>5.7)break;
    dist+=gap*.69;
  }
  if(gap>.0015){pixel=vec4(0.);return;}
  vec3 p=eye+dist*ray;
  vec3 n=normalAt(p);
  vec3 inner=refract(ray,n,1./1.333);
  float front=fresnel(-dot(ray,n),-dot(inner,n),1./1.333);
  vec3 col=front*scene(reflect(ray,n));
  vec3 weight=vec3(1.-front);
  vec3 origin=p;
  float depth=0.;
  for(int i=0;i<5;i++){
    vec3 q=exitPoint(origin,inner);
    if(i==0)depth=length(q-p);
    weight*=exp(-length(q-origin)*vec3(.001,.001,.001));
    vec3 back=-normalAt(q);
    vec3 outRay=refract(inner,back,1.333);
    if(dot(outRay,outRay)>.5){
      float f=fresnel(-dot(inner,back),-dot(outRay,back),1.333);
      col+=weight*(1.-f)*scene(outRay);
      weight*=f;
      if(weight.b<.006)break;
    }
    inner=reflect(inner,back);
    origin=q;
  }
  col+=weight*vec3(.002,.004,.007);
  col=bubbles(col,p,refract(ray,n,1./1.333),depth);
  col=expose(col);
  // Leave the centre clear. Limit the diffuse shading to a thin band
  // inside the silhouette and let reflections cover it, not darken it.
  float edge=clamp(1.-abs(dot(ray,n)),0.,1.);
  float rim=smoothstep(.26,.72,edge);
  float light=max(col.r,max(col.g,col.b));
  float glint=smoothstep(.16,.78,light);
  float arc=dot(n,normalize(vec3(-.65,.75,0.)));
  float crest=smoothstep(.67,.9,edge);
  float sparkle=pow(abs(arc),4.)*smoothstep(.29,.55,edge);
  float shadow=.012+.34*rim;
  vec3 tint=vec3(.08,.22,.34)*shadow;
  float highlight=mix(.32*crest+.62*sparkle,1.,glint);
  vec3 shine=mix(vec3(.93,.99,1.),col/max(.001,light),glint);
  pixel=vec4(mix(tint,shine,highlight),mix(shadow,1.,highlight));
}
</script>
<script>
const canvas=document.querySelector('#waterView'),info=document.querySelector('#fallback');

const gl=canvas.getContext('webgl2',{alpha:true});
function setup(){
  if(!gl)throw Error('当前浏览器未启用 WebGL 2');
  const program=gl.createProgram();
  function add(type,source){
    const shader=gl.createShader(type);
    gl.shaderSource(shader,source);gl.compileShader(shader);
    if(!gl.getShaderParameter(shader,gl.COMPILE_STATUS))throw Error(gl.getShaderInfoLog(shader));
    gl.attachShader(program,shader);
  }
  add(gl.VERTEX_SHADER,`#version 300 es
  void main(){gl_Position=vec4(gl_VertexID==1?3.:-1.,gl_VertexID==2?3.:-1.,0.,1.);}`);
  add(gl.FRAGMENT_SHADER,document.getElementById('water').textContent);
  gl.linkProgram(program);
  if(!gl.getProgramParameter(program,gl.LINK_STATUS))throw Error(gl.getProgramInfoLog(program));
  gl.useProgram(program);
  return ['t','sound','size','phase','quadrature'].map(name=>gl.getUniformLocation(program,name));
}
try{
  const [timeLoc,soundLoc,sizeLoc,phaseLoc,quadratureLoc]=setup();
  const dropLoc=gl.getUniformLocation(gl.getParameter(gl.CURRENT_PROGRAM),'drops[0]');
  const volumeLoc=gl.getUniformLocation(gl.getParameter(gl.CURRENT_PROGRAM),'displaced');
  const program=gl.getParameter(gl.CURRENT_PROGRAM);
  const neckLoc=gl.getUniformLocation(program,'necks[0]');
  const countLoc=gl.getUniformLocation(program,'activeDrops');
  const satellites=new Float32Array(24), necks=new Float32Array(24);

  let last=0,clock=0,level=0,peak=0,peakStart=-1,nextLaunch=0;
  let group=[];
  function launchDrops(strength){
    const count=1+Math.floor(5.95*strength);
    const heading=Math.random()*Math.PI*2;
    group=Array.from({length:count},(_,index)=>{
      const variation=Math.random();
      return {
        birth:clock+.09*index+.055*Math.random(),
        angle:heading+(index+.32*Math.random())*Math.PI*2/count,
        drift:(.18+.26*Math.random())*(Math.random()<.5?-1:1),
        radius:(.037+.062*strength)*(.7+.43*variation),
        range:1.045+.225*strength+.052*Math.random(),
        duration:2.04+.84*strength+.34*Math.random()
      };
    });
    nextLaunch=Math.max(...group.map(drop=>drop.birth+drop.duration))+.07;
  }
  function updateDrops(dt){
    const amplitude=Math.max(...energy);
    level+=(amplitude-level)*(1-Math.exp(-dt*(amplitude>level?36:10)));
    // Capture the syllable peak before deciding how much water to release.
    if(clock>=nextLaunch && peakStart<0 && level>.57)peakStart=clock;
    if(peakStart>=0){
      peak=Math.max(peak,level);
      if(clock-peakStart>=.19){
        launchDrops(Math.min(1,(peak-.57)/.43));
        peak=0;
        peakStart=-1;
      }
    }
    let volume=0,count=0;
    for(const drop of group){
      const progress=(clock-drop.birth)/drop.duration;
      if(progress<0||progress>=1)continue;
      const outward=progress<.41;
      const arc=outward?progress/.41:(1-progress)/.59;
      const separation=Math.sin(arc*Math.PI*.5);
      const angle=drop.angle+drop.drift*progress+.04*Math.sin(5*progress);
      const distance=.63+separation*(drop.range-.63);
      const r=drop.radius;
      const z=.08*Math.sin(2*angle+progress*3);
      const planar=Math.sqrt(1-z*z);
      const x=planar*Math.cos(angle),y=planar*Math.sin(angle);
      const reach=.865+r+(outward ? .121 : .077);
      const pull=Math.min(1,Math.max(0,(reach-distance)/.085));
      satellites.set([distance*x,distance*y,distance*z,r],4*count);
      necks.set([x,y,z,pull],4*count);
      volume+=r**3*Math.max(0,Math.min(1,(distance-.76)/.22));
      count++;
    }
    gl.uniform1i(countLoc,count);
    gl.uniform4fv(neckLoc,necks);
    gl.uniform4fv(dropLoc,satellites);
    gl.uniform1f(volumeLoc,volume/(3*.865*.865));
  }
  const energy=[0,0,0], position=[0,0,0], velocity=[0,0,0];
  const phase=[0,0,0], quadrature=[0,0,0];
  // Rayleigh drop frequencies scale with sqrt(l*(l-1)*(l+2)).
  const rates=[2,3,4].map(l=>1.14*Math.sqrt(l*(l-1)*(l+2)));
  function renderWater(){
    gl.uniform3fv(phaseLoc,phase);
    gl.uniform3fv(quadratureLoc,quadrature);
    gl.uniform1f(timeLoc,clock);gl.uniform3fv(soundLoc,energy);gl.uniform1f(sizeLoc,canvas.width);
    gl.drawArrays(gl.TRIANGLES,0,3);
  }
  const input=[0,0,0];
  function draw(now){
    const dt=Math.min(.12,(now-last)/1000);
    if(!running){ last=now; return; }
    animation=requestAnimationFrame(draw);
    if(now-last<15)return;
    last=now;
    // Compress the speech range in dB so quiet syllables also change the silhouette.
    const target=input.map((r,i)=>Math.max(0,Math.min(1,
      (20*Math.log10(Math.max(1e-6,r))+[59,61,65][i])/36)));
    for(let i=0;i<3;i++)input[i]*=Math.exp(-dt*26);
    const steps=Math.max(1,Math.ceil(dt*120));
    const step=dt/steps;
    for(let j=0;j<steps;j++){
      clock+=step;
      for(let i=0;i<3;i++){
        const drive=target[i]*.74+target[0]*.26;
        energy[i]+=(drive-energy[i])*(1-Math.exp(-step*(drive>energy[i]?38:9)));
        const rate=rates[i], angle=rate*clock+i*2.1;
        const force=drive*Math.cos(angle)*[1.08,2.3,3.5][i];
        velocity[i]+=step*(force-rate*rate*position[i]-(1.98+i*1.25)*velocity[i]);
        position[i]+=step*velocity[i];
        const amplitude=[.036,.021,.009][i];
        const response=energy[i]*[.185,.122,.082][i];
        phase[i]=amplitude*Math.sin(angle*.52)+position[i]+response*Math.sin(angle);
        quadrature[i]=amplitude*.82*Math.cos(angle*.52)+velocity[i]/rate*.68+response*Math.cos(angle);
      }
    }
    updateDrops(dt);
    renderWater();
  }
  let running=false,animation=0;
  window.waterState=(visible,active)=>{
    cancelAnimationFrame(animation);
    running=visible&&active;
    if(!running){
      input.fill(0);energy.fill(0);position.fill(0);velocity.fill(0);
      group=[];level=peak=nextLaunch=0;peakStart=-1;
      clock=1.8;
      for(let i=0;i<3;i++){
        const angle=rates[i]*clock+i*2.1, amp=[.036,.021,.009][i];
        phase[i]=amp*Math.sin(angle*.52);
        quadrature[i]=amp*.82*Math.cos(angle*.52);
      }
      updateDrops(0);
      if(visible)renderWater();
      return;
    }
    last=performance.now();
    animation=requestAnimationFrame(draw);
  };
  window.waterLevel=bands=>{
    if(running)for(let i=0;i<3;i++)input[i]=Math.max(input[i],bands[i]);
  };
  info.hidden=true;
}catch(error){console.error(error)}
</script>
"""#
}
