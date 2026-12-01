// Three.js 三维场景：DEM 地形、地块/敏感区/水塘/障碍、航线、无人机模型、
// 20 万雾滴 Points（位置来自仿真引擎的 renderPositions）、地面热图叠加、轨道相机。
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import type { Plot, Route, GridSnapshot, Aircraft } from '../core/types';
import { heatColor } from './map2d';

export class Scene3D {
  readonly renderer: THREE.WebGLRenderer;
  readonly scene: THREE.Scene;
  readonly camera: THREE.PerspectiveCamera;
  readonly controls: OrbitControls;
  private mount: HTMLElement;
  private ro: ResizeObserver;
  private plot: Plot | null = null;
  private routeGroup = new THREE.Group();
  private featureGroup = new THREE.Group();
  private droneGroup = new THREE.Group();
  private rotorMeshes: THREE.Mesh[] = [];
  private points: THREE.Points | null = null;
  private posAttr: THREE.BufferAttribute | null = null;
  private heatMesh: THREE.Mesh | null = null;
  private heatTex: THREE.CanvasTexture | null = null;
  private heatCanvas: HTMLCanvasElement;
  private raf = 0;
  private lastT = performance.now();
  private disposed = false;
  private windArrow: THREE.ArrowHelper | null = null;

  constructor(mount: HTMLElement) {
    this.mount = mount;
    this.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: false, powerPreference: 'high-performance' });
    this.renderer.setPixelRatio(Math.min(2, window.devicePixelRatio || 1));
    this.renderer.setSize(mount.clientWidth || 800, mount.clientHeight || 600);
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    mount.appendChild(this.renderer.domElement);

    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color('#0b1512');
    this.scene.fog = new THREE.Fog('#0b1512', 420, 900);

    this.camera = new THREE.PerspectiveCamera(52, (mount.clientWidth || 800) / (mount.clientHeight || 600), 0.5, 2000);
    this.camera.position.set(150, 130, 190);

    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.08;
    this.controls.maxDistance = 700;
    this.controls.minDistance = 6;
    this.controls.maxPolarAngle = Math.PI * 0.495;
    this.controls.target.set(0, 2, 0);

    const hemi = new THREE.HemisphereLight('#dff5e8', '#1a2a22', 1.15);
    this.scene.add(hemi);
    const sun = new THREE.DirectionalLight('#fff4e0', 2.0);
    sun.position.set(120, 180, 80);
    this.scene.add(sun);
    const fill = new THREE.DirectionalLight('#9ec5ff', 0.5);
    fill.position.set(-100, 60, -120);
    this.scene.add(fill);

    this.scene.add(this.featureGroup, this.routeGroup, this.droneGroup);
    this.buildBaseGround();
    this.heatCanvas = document.createElement('canvas');
    this.heatCanvas.width = 256;
    this.heatCanvas.height = 256;

    this.ro = new ResizeObserver(() => this.resize());
    this.ro.observe(mount);
    this.loop();
  }

  private buildBaseGround() {
    const geo = new THREE.PlaneGeometry(1600, 1600);
    const mat = new THREE.MeshStandardMaterial({ color: '#2c4437', roughness: 1, metalness: 0 });
    const ground = new THREE.Mesh(geo, mat);
    ground.rotation.x = -Math.PI / 2;
    ground.position.y = -0.12;
    this.scene.add(ground);
    // 网格参考线
    const grid = new THREE.GridHelper(600, 60, '#274034', '#1d3027');
    (grid.material as THREE.Material).transparent = true;
    (grid.material as THREE.Material).opacity = 0.35;
    grid.position.y = -0.08;
    this.scene.add(grid);
  }

  private resize() {
    const w = this.mount.clientWidth;
    const h = this.mount.clientHeight;
    if (w === 0 || h === 0) return;
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(w, h);
  }

  /** 设置地块并构建地形与要素 */
  setPlot(plot: Plot): void {
    this.plot = plot;
    // 清旧
    for (const g of [this.featureGroup]) {
      while (g.children.length) {
        const c = g.children.pop()!;
        disposeObject(c);
      }
    }
    this.buildTerrain(plot);
    this.buildFeatures(plot);
    this.framePlot(plot);
  }

  private terrainY(plot: Plot, x: number, z: number): number {
    const dem = plot.dem;
    const h = dem.heights instanceof Float32Array ? dem.heights : Float32Array.from(dem.heights);
    let fx = (x - dem.minX) / dem.cell;
    let fz = (z - dem.minZ) / dem.cell;
    fx = Math.max(0, Math.min(dem.nx - 1.001, fx));
    fz = Math.max(0, Math.min(dem.nz - 1.001, fz));
    const ix = Math.floor(fx), iz = Math.floor(fz);
    const tx = fx - ix, tz = fz - iz;
    const at = (ix2: number, iz2: number) => h[iz2 * dem.nx + ix2];
    const h00 = at(ix, iz), h10 = at(Math.min(dem.nx - 1, ix + 1), iz);
    const h01 = at(ix, Math.min(dem.nz - 1, iz + 1));
    const h11 = at(Math.min(dem.nx - 1, ix + 1), Math.min(dem.nz - 1, iz + 1));
    return (h00 * (1 - tx) + h10 * tx) * (1 - tz) + (h01 * (1 - tx) + h11 * tx) * tz;
  }

  private buildTerrain(plot: Plot): void {
    const dem = plot.dem;
    const h = dem.heights instanceof Float32Array ? dem.heights : Float32Array.from(dem.heights);
    const n = dem.nx * dem.nz;
    const positions = new Float32Array(n * 3);
    const colors = new Float32Array(n * 3);
    let hmin = Infinity, hmax = -Infinity;
    for (let i = 0; i < n; i++) { hmin = Math.min(hmin, h[i]); hmax = Math.max(hmax, h[i]); }
    const range = hmax - hmin || 1;
    const cLow = new THREE.Color('#7fa86b');
    const cHigh = new THREE.Color('#b39a72');
    const cTmp = new THREE.Color();
    for (let iz = 0; iz < dem.nz; iz++) {
      for (let ix = 0; ix < dem.nx; ix++) {
        const i = iz * dem.nx + ix;
        const x = dem.minX + ix * dem.cell;
        const z = dem.minZ + iz * dem.cell;
        const y = h[i];
        positions[i * 3] = x;
        positions[i * 3 + 1] = y;
        positions[i * 3 + 2] = z;
        const t = (y - hmin) / range;
        cTmp.copy(cLow).lerp(cHigh, t * 0.85);
        // 梯田台面加一点条带明暗
        const band = Math.floor((z - dem.minZ) / 20) % 2 === 0 ? 0.04 : -0.02;
        colors[i * 3] = Math.max(0, cTmp.r + band);
        colors[i * 3 + 1] = Math.max(0, cTmp.g + band);
        colors[i * 3 + 2] = Math.max(0, cTmp.b + band);
      }
    }
    const indices: number[] = [];
    for (let iz = 0; iz < dem.nz - 1; iz++) {
      for (let ix = 0; ix < dem.nx - 1; ix++) {
        const a = iz * dem.nx + ix;
        const b = a + 1;
        const c = a + dem.nx;
        const d = c + 1;
        indices.push(a, c, b, b, c, d);
      }
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geo.setAttribute('color', new THREE.BufferAttribute(colors, 3));
    geo.setIndex(indices);
    geo.computeVertexNormals();
    const mat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.96, metalness: 0.02 });
    const mesh = new THREE.Mesh(geo, mat);
    this.featureGroup.add(mesh);

    // 地块边界线
    const loopPts = plot.boundary.map((p) => new THREE.Vector3(p.x, this.terrainY(plot, p.x, p.z) + 0.12, p.z));
    const loopGeo = new THREE.BufferGeometry().setFromPoints(loopPts);
    const loop = new THREE.LineLoop(loopGeo, new THREE.LineBasicMaterial({ color: '#34d399' }));
    this.featureGroup.add(loop);
  }

  private polyShapeMesh(pts: { x: number; z: number }[], color: string, opacity: number, yOff = 0.1): THREE.Mesh {
    const shape = new THREE.Shape(pts.map((p) => new THREE.Vector2(p.x, -p.z)));
    const geo = new THREE.ShapeGeometry(shape);
    geo.rotateX(-Math.PI / 2);
    const mat = new THREE.MeshStandardMaterial({
      color, transparent: true, opacity, roughness: 0.8, side: THREE.DoubleSide, depthWrite: false,
    });
    const mesh = new THREE.Mesh(geo, mat);
    // 顶点贴地
    const pos = geo.getAttribute('position') as THREE.BufferAttribute;
    for (let i = 0; i < pos.count; i++) {
      const x = pos.getX(i);
      const z = pos.getZ(i);
      pos.setY(i, this.plot ? this.terrainY(this.plot, x, z) + yOff : yOff);
    }
    geo.computeVertexNormals();
    return mesh;
  }

  private polyOutline(pts: { x: number; z: number }[], color: string, yOff = 0.16): THREE.LineLoop {
    const vecs = pts.map((p) => new THREE.Vector3(p.x, this.plot ? this.terrainY(this.plot, p.x, p.z) + yOff : yOff, p.z));
    const geo = new THREE.BufferGeometry().setFromPoints(vecs);
    return new THREE.LineLoop(geo, new THREE.LineBasicMaterial({ color }));
  }

  private buildFeatures(plot: Plot): void {
    // 敏感区
    const sensColor: Record<string, string> = {
      mulberry: '#8b5cf6', rice: '#0ea5e9', tea: '#65a30d', orchard: '#d97706', vegetable: '#ea580c', aquaculture: '#0284c7', other: '#64748b',
    };
    for (const z of plot.sensitive) {
      this.featureGroup.add(this.polyShapeMesh(z.points, sensColor[z.kind] ?? '#64748b', 0.30, 0.12));
      this.featureGroup.add(this.polyOutline(z.points, sensColor[z.kind] ?? '#64748b', 0.2));
      this.addLabel(z.name, centroid3(z.points, plot), sensColor[z.kind] ?? '#64748b');
    }
    // 水塘
    for (const p of plot.ponds) {
      this.featureGroup.add(this.polyShapeMesh(p.points, '#38bdf8', 0.62, 0.1));
      this.featureGroup.add(this.polyOutline(p.points, '#0369a1', 0.18));
    }
    // 障碍
    for (const o of plot.obstacles) {
      const c = centroid2(o.points);
      const gy = this.terrainY(plot, c.x, c.z);
      if (o.kind === 'tree') {
        const trunk = new THREE.Mesh(new THREE.CylinderGeometry(0.25, 0.35, o.heightM * 0.4, 6), new THREE.MeshStandardMaterial({ color: '#6b4423', roughness: 1 }));
        trunk.position.set(c.x, gy + o.heightM * 0.2, c.z);
        const crown = new THREE.Mesh(new THREE.ConeGeometry(o.heightM * 0.32, o.heightM * 0.75, 8), new THREE.MeshStandardMaterial({ color: '#15803d', roughness: 1 }));
        crown.position.set(c.x, gy + o.heightM * 0.4 + o.heightM * 0.375, c.z);
        this.featureGroup.add(trunk, crown);
      } else if (o.kind === 'pole') {
        const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.12, 0.16, o.heightM, 6), new THREE.MeshStandardMaterial({ color: '#475569' }));
        pole.position.set(c.x, gy + o.heightM / 2, c.z);
        this.featureGroup.add(pole);
      } else {
        const b = bounds2(o.points);
        const w = Math.max(2, b.maxX - b.minX);
        const d = Math.max(2, b.maxZ - b.minZ);
        const box = new THREE.Mesh(new THREE.BoxGeometry(w, o.heightM, d), new THREE.MeshStandardMaterial({ color: '#94a3b8', roughness: 0.9 }));
        box.position.set(c.x, gy + o.heightM / 2, c.z);
        const roof = new THREE.Mesh(new THREE.BoxGeometry(w + 0.6, 0.4, d + 0.6), new THREE.MeshStandardMaterial({ color: '#b45309', roughness: 0.8 }));
        roof.position.set(c.x, gy + o.heightM + 0.2, c.z);
        this.featureGroup.add(box, roof);
      }
    }
  }

  private addLabel(text: string, pos: THREE.Vector3, color: string) {
    const canvas = document.createElement('canvas');
    canvas.width = 256; canvas.height = 64;
    const ctx = canvas.getContext('2d')!;
    ctx.fillStyle = 'rgba(8,20,15,0.78)';
    const r = 14;
    ctx.beginPath();
    ctx.roundRect(4, 8, 248, 48, r);
    ctx.fill();
    ctx.strokeStyle = color;
    ctx.lineWidth = 3;
    ctx.stroke();
    ctx.fillStyle = '#ecfdf5';
    ctx.font = '600 26px "Microsoft YaHei", sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(text.length > 12 ? text.slice(0, 12) + '…' : text, 128, 33);
    const tex = new THREE.CanvasTexture(canvas);
    const mat = new THREE.SpriteMaterial({ map: tex, transparent: true, depthTest: false });
    const sp = new THREE.Sprite(mat);
    sp.scale.set(16, 4, 1);
    sp.position.copy(pos).add(new THREE.Vector3(0, 3.2, 0));
    sp.renderOrder = 10;
    this.featureGroup.add(sp);
  }

  setRoute(route: Route | null): void {
    while (this.routeGroup.children.length) {
      const c = this.routeGroup.children.pop()!;
      disposeObject(c);
    }
    if (!route) return;
    const positions: number[] = [];
    const colors: number[] = [];
    const cSpray = new THREE.Color('#34d399');
    const cTurn = new THREE.Color('#94a3b8');
    const cDetour = new THREE.Color('#f59e0b');
    for (const s of route.segments) {
      const yA = this.plot ? this.terrainY(this.plot, s.ax, s.az) + 0.35 : 0.35;
      const yB = this.plot ? this.terrainY(this.plot, s.bx, s.bz) + 0.35 : 0.35;
      positions.push(s.ax, yA, s.az, s.bx, yB, s.bz);
      const col = s.spray ? cSpray : s.kind === 'detour' ? cDetour : cTurn;
      colors.push(col.r, col.g, col.b, col.r, col.g, col.b);
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    geo.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
    const lines = new THREE.LineSegments(geo, new THREE.LineBasicMaterial({ vertexColors: true, transparent: true, opacity: 0.95 }));
    this.routeGroup.add(lines);
  }

  buildDrone(aircraft: Aircraft): void {
    while (this.droneGroup.children.length) {
      const c = this.droneGroup.children.pop()!;
      disposeObject(c);
    }
    this.rotorMeshes = [];
    const bodyMat = new THREE.MeshStandardMaterial({ color: '#e2e8f0', roughness: 0.4, metalness: 0.3 });
    const darkMat = new THREE.MeshStandardMaterial({ color: '#1f2937', roughness: 0.6 });
    const body = new THREE.Mesh(new THREE.BoxGeometry(0.9, 0.32, 1.5), bodyMat);
    this.droneGroup.add(body);
    const tank = new THREE.Mesh(new THREE.BoxGeometry(0.7, 0.4, 0.9), new THREE.MeshStandardMaterial({ color: '#15935a', roughness: 0.5 }));
    tank.position.y = -0.32;
    this.droneGroup.add(tank);
    const n = aircraft.rotorCount;
    const R = aircraft.rotorRadiusM;
    for (let k = 0; k < n; k++) {
      const a = (k / n) * Math.PI * 2 + Math.PI / 4;
      const rx = Math.cos(a) * R;
      const rz = Math.sin(a) * R;
      // 机臂
      const armLen = R;
      const arm = new THREE.Mesh(new THREE.CylinderGeometry(0.05, 0.05, armLen, 6), darkMat);
      arm.position.set(rx / 2, 0.05, rz / 2);
      arm.rotation.z = Math.PI / 2;
      arm.rotation.y = -a;
      this.droneGroup.add(arm);
      // 旋翼座 + 桨盘
      const mast = new THREE.Mesh(new THREE.CylinderGeometry(0.09, 0.09, 0.18, 8), darkMat);
      mast.position.set(rx, 0.18, rz);
      const rotor = new THREE.Mesh(
        new THREE.CylinderGeometry(0.55, 0.55, 0.03, 20),
        new THREE.MeshStandardMaterial({ color: '#cbd5e1', transparent: true, opacity: 0.55, roughness: 0.3 }),
      );
      rotor.position.set(rx, 0.3, rz);
      this.rotorMeshes.push(rotor);
      this.droneGroup.add(mast, rotor);
    }
    // 下洗光锥（半透明）
    const cone = new THREE.Mesh(
      new THREE.ConeGeometry(R * 1.1, aircraft.heightM, 24, 1, true),
      new THREE.MeshBasicMaterial({ color: '#7dd3fc', transparent: true, opacity: 0.07, side: THREE.DoubleSide, depthWrite: false }),
    );
    cone.position.y = -aircraft.heightM / 2;
    cone.rotation.x = Math.PI;
    this.droneGroup.add(cone);
    this.droneGroup.visible = false;
    this.scene.add(this.droneGroup);
  }

  /** 绑定引擎位置数组（N*3，原地更新） */
  bindParticles(arr: Float32Array, n: number): void {
    if (this.points) {
      this.scene.remove(this.points);
      this.points.geometry.dispose();
      (this.points.material as THREE.Material).dispose();
    }
    const geo = new THREE.BufferGeometry();
    this.posAttr = new THREE.BufferAttribute(arr, 3);
    this.posAttr.setUsage(THREE.DynamicDrawUsage);
    geo.setAttribute('position', this.posAttr);
    geo.setDrawRange(0, n);
    const tex = makeDropletSprite();
    const mat = new THREE.PointsMaterial({
      size: 0.85, map: tex, color: '#cfeaff', transparent: true, opacity: 0.92,
      depthWrite: false, sizeAttenuation: true, blending: THREE.NormalBlending,
    });
    this.points = new THREE.Points(geo, mat);
    this.points.frustumCulled = false;
    this.scene.add(this.points);
  }

  updateParticles(): void {
    if (this.posAttr) this.posAttr.needsUpdate = true;
  }

  updateDrone(x: number, y: number, z: number, vx: number, vz: number, dt: number, visible: boolean): void {
    this.droneGroup.visible = visible;
    if (!visible) return;
    this.droneGroup.position.set(x, y + 0.5, z);
    const hl = Math.hypot(vx, vz);
    if (hl > 0.05) this.droneGroup.rotation.y = Math.atan2(vx, vz);
    for (const r of this.rotorMeshes) r.rotation.y += dt * 42;
  }

  /** 用沉积格网更新地面热图叠加 */
  setHeatmap(grid: GridSnapshot | null): void {
    if (this.heatMesh) {
      this.scene.remove(this.heatMesh);
      this.heatMesh.geometry.dispose();
      (this.heatMesh.material as THREE.Material).dispose();
      this.heatMesh = null;
    }
    if (this.heatTex) { this.heatTex.dispose(); this.heatTex = null; }
    if (!grid || !this.plot) return;
    const c = this.heatCanvas;
    c.width = grid.nx; c.height = grid.nz;
    const ctx = c.getContext('2d')!;
    const img = ctx.createImageData(grid.nx, grid.nz);
    const sorted = grid.density.filter((d) => d > 0).slice().sort((a, b) => a - b);
    const maxV = sorted.length ? sorted[Math.floor(sorted.length * 0.98)] : 1;
    for (let iz = 0; iz < grid.nz; iz++) {
      for (let ix = 0; ix < grid.nx; ix++) {
        const idx = iz * grid.nx + ix;
        const d = grid.density[idx];
        const col = d > 0 && grid.count[idx] > 0 ? heatColor(Math.min(1, d / (maxV || 1))) : 'rgba(0,0,0,0)';
        const m = col.match(/[\d.]+/g)!.map(Number);
        const o = (iz * grid.nx + ix) * 4;
        img.data[o] = m[0]; img.data[o + 1] = m[1]; img.data[o + 2] = m[2]; img.data[o + 3] = Math.round((m[3] ?? 1) * 255 * 0.8);
      }
    }
    ctx.putImageData(img, 0, 0);
    this.heatTex = new THREE.CanvasTexture(c);
    this.heatTex.colorSpace = THREE.SRGBColorSpace;
    const sx = grid.nx * grid.cell;
    const sz = grid.nz * grid.cell;
    const geo = new THREE.PlaneGeometry(sx, sz);
    geo.rotateX(-Math.PI / 2);
    const mat = new THREE.MeshBasicMaterial({ map: this.heatTex, transparent: true, depthWrite: false, opacity: 0.92 });
    this.heatMesh = new THREE.Mesh(geo, mat);
    this.heatMesh.position.set(grid.minX + sx / 2, 0.22, grid.minZ + sz / 2);
    this.heatMesh.renderOrder = 2;
    this.scene.add(this.heatMesh);
  }

  /** 实时原始格网热图（GPU/CPU 引擎读回的定点数据，按质量单位归一化） */
  setHeatmapRaw(raw: { nx: number; nz: number; minX: number; minZ: number; cell: number; count: Uint32Array; massNg: Uint32Array } | null): void {
    if (this.heatMesh) {
      this.scene.remove(this.heatMesh);
      this.heatMesh.geometry.dispose();
      (this.heatMesh.material as THREE.Material).dispose();
      this.heatMesh = null;
    }
    if (this.heatTex) { this.heatTex.dispose(); this.heatTex = null; }
    if (!raw) return;
    const c = this.heatCanvas;
    c.width = raw.nx; c.height = raw.nz;
    const ctx = c.getContext('2d')!;
    const img = ctx.createImageData(raw.nx, raw.nz);
    const vals = Array.from(raw.massNg).filter((v) => v > 0).sort((a, b) => a - b);
    const maxV = vals.length ? vals[Math.floor(vals.length * 0.98)] : 1;
    for (let iz = 0; iz < raw.nz; iz++) {
      for (let ix = 0; ix < raw.nx; ix++) {
        const idx = iz * raw.nx + ix;
        const v = raw.massNg[idx];
        const col = v > 0 && raw.count[idx] > 0 ? heatColor(Math.min(1, v / (maxV || 1))) : 'rgba(0,0,0,0)';
        const m = col.match(/[\d.]+/g)!.map(Number);
        const o = (iz * raw.nx + ix) * 4;
        img.data[o] = m[0]; img.data[o + 1] = m[1]; img.data[o + 2] = m[2]; img.data[o + 3] = Math.round((m[3] ?? 1) * 255 * 0.8);
      }
    }
    ctx.putImageData(img, 0, 0);
    this.heatTex = new THREE.CanvasTexture(c);
    this.heatTex.colorSpace = THREE.SRGBColorSpace;
    const sx = raw.nx * raw.cell;
    const sz = raw.nz * raw.cell;
    const geo = new THREE.PlaneGeometry(sx, sz);
    geo.rotateX(-Math.PI / 2);
    const mat = new THREE.MeshBasicMaterial({ map: this.heatTex, transparent: true, depthWrite: false, opacity: 0.92 });
    this.heatMesh = new THREE.Mesh(geo, mat);
    this.heatMesh.position.set(raw.minX + sx / 2, 0.22, raw.minZ + sz / 2);
    this.heatMesh.renderOrder = 2;
    this.scene.add(this.heatMesh);
  }

  setWindArrow(dirDeg: number, speed: number): void {
    if (this.windArrow) {
      this.scene.remove(this.windArrow);
      this.windArrow.dispose();
    }
    const rad = (dirDeg * Math.PI) / 180;
    const dir = new THREE.Vector3(Math.sin(rad), 0, -Math.cos(rad)).normalize();
    const origin = new THREE.Vector3(0, 14, 0);
    const len = 8 + speed * 2.2;
    this.windArrow = new THREE.ArrowHelper(dir, origin, len, 0x60a5fa, 3.2, 1.8);
    (this.windArrow.line.material as THREE.Material).transparent = true;
    (this.windArrow.line.material as THREE.Material).opacity = 0.8;
    this.scene.add(this.windArrow);
  }

  framePlot(plot: Plot): void {
    const pts = [...plot.boundary, ...plot.sensitive.flatMap((s) => s.points), ...plot.obstacles.flatMap((o) => o.points)];
    let minX = Infinity, minZ = Infinity, maxX = -Infinity, maxZ = -Infinity;
    for (const p of pts) { minX = Math.min(minX, p.x); maxX = Math.max(maxX, p.x); minZ = Math.min(minZ, p.z); maxZ = Math.max(maxZ, p.z); }
    const cx = (minX + maxX) / 2;
    const cz = (minZ + maxZ) / 2;
    const span = Math.max(maxX - minX, maxZ - minZ);
    this.controls.target.set(cx, 2, cz);
    this.camera.position.set(cx + span * 0.85, span * 0.72 + 20, cz + span * 1.05);
    this.camera.near = 0.5;
    this.camera.far = 2500;
    this.camera.updateProjectionMatrix();
    this.controls.update();
  }

  private loop = () => {
    if (this.disposed) return;
    this.raf = requestAnimationFrame(this.loop);
    const now = performance.now();
    const dt = Math.min(0.05, (now - this.lastT) / 1000);
    this.lastT = now;
    this.controls.update();
    // 旋翼在 updateDrone 中按 dt 旋转；无无人机时也让桨转一点
    this.renderer.render(this.scene, this.camera);
    void dt;
  };

  renderOnce(): void {
    this.controls.update();
    this.renderer.render(this.scene, this.camera);
  }

  dispose(): void {
    this.disposed = true;
    cancelAnimationFrame(this.raf);
    this.ro.disconnect();
    this.controls.dispose();
    this.renderer.dispose();
    this.renderer.domElement.remove();
  }
}

function makeDropletSprite(): THREE.Texture {
  const c = document.createElement('canvas');
  c.width = 64; c.height = 64;
  const ctx = c.getContext('2d')!;
  const g = ctx.createRadialGradient(32, 32, 0, 32, 32, 32);
  g.addColorStop(0, 'rgba(255,255,255,1)');
  g.addColorStop(0.25, 'rgba(210,240,255,0.9)');
  g.addColorStop(0.6, 'rgba(150,210,255,0.35)');
  g.addColorStop(1, 'rgba(150,210,255,0)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, 64, 64);
  const tex = new THREE.CanvasTexture(c);
  return tex;
}

function centroid2(pts: { x: number; z: number }[]): { x: number; z: number } {
  let x = 0, z = 0;
  for (const p of pts) { x += p.x; z += p.z; }
  return { x: x / pts.length, z: z / pts.length };
}
function centroid3(pts: { x: number; z: number }[], plot: Plot): THREE.Vector3 {
  const c = centroid2(pts);
  return new THREE.Vector3(c.x, plot ? 0 : 0, c.z);
}
function bounds2(pts: { x: number; z: number }[]) {
  let minX = Infinity, minZ = Infinity, maxX = -Infinity, maxZ = -Infinity;
  for (const p of pts) { minX = Math.min(minX, p.x); maxX = Math.max(maxX, p.x); minZ = Math.min(minZ, p.z); maxZ = Math.max(maxZ, p.z); }
  return { minX, minZ, maxX, maxZ };
}
function disposeObject(obj: THREE.Object3D) {
  obj.traverse((o) => {
    const mesh = o as THREE.Mesh;
    if (mesh.geometry) mesh.geometry.dispose();
    const mat = (mesh as any).material as THREE.Material | THREE.Material[] | undefined;
    if (Array.isArray(mat)) mat.forEach((m) => m.dispose());
    else if (mat) mat.dispose();
  });
}
