// WebGPU 计算引擎：雾滴状态全部在 compute shader 中推进，
// 位置缓冲异步读回供 Three.js 渲染；格网原子累加结果读回做分析。
import type { SimConfig, GridRaw } from '../core/types';
import { SIM_WGSL } from './wgsl';
import { gridChecksum } from '../core/analysis';
import { windVector, EVAP_K0, D_MIN_M, MAX_AGE_S } from '../core/physics';
import {
  buildGridSetup, buildTrack, sampleDrone, UNIFORM_LAYOUT, UNIFORM_BYTES, PARTICLE_STRIDE, MASS_UNIT_NG,
} from './common';
import type { SimEngine, EngineTiming } from './cpu-engine';

export class WebGpuSimEngine implements SimEngine {
  readonly kind = 'webgpu' as const;
  readonly N: number;
  readonly cfg: SimConfig;
  time = 0;
  ticks = 0;
  landed = 0;
  evaporated = 0;
  outOfDomain = 0;
  readonly renderPositions: Float32Array;

  private device: GPUDevice;
  private pipeline: GPUComputePipeline;
  private bindGroup: GPUBindGroup;
  private uniformBuf: GPUBuffer;
  private uniformData: ArrayBuffer;
  private uniformView: DataView;
  private particlesBuf: GPUBuffer;
  private posOutBuf: GPUBuffer;
  private gridCountBuf: GPUBuffer;
  private gridMassBuf: GPUBuffer;
  private terrainBuf: GPUBuffer;
  private binsBuf: GPUBuffer;
  private track;
  private setup;
  private posStaging: GPUBuffer | null = null;
  private posPending = false;
  private disposed = false;
  private shaderLog: string[] = [];

  private constructor(cfg: SimConfig, device: GPUDevice, resources: {
    pipeline: GPUComputePipeline; bindGroup: GPUBindGroup;
    uniformBuf: GPUBuffer; uniformData: ArrayBuffer; uniformView: DataView;
    particlesBuf: GPUBuffer; posOutBuf: GPUBuffer;
    gridCountBuf: GPUBuffer; gridMassBuf: GPUBuffer;
    terrainBuf: GPUBuffer; binsBuf: GPUBuffer;
    track: ReturnType<typeof buildTrack>; setup: ReturnType<typeof buildGridSetup>;
  }) {
    this.cfg = cfg;
    this.N = cfg.spray.particleCount;
    this.device = device;
    this.pipeline = resources.pipeline;
    this.bindGroup = resources.bindGroup;
    this.uniformBuf = resources.uniformBuf;
    this.uniformData = resources.uniformData;
    this.uniformView = resources.uniformView;
    this.particlesBuf = resources.particlesBuf;
    this.posOutBuf = resources.posOutBuf;
    this.gridCountBuf = resources.gridCountBuf;
    this.gridMassBuf = resources.gridMassBuf;
    this.terrainBuf = resources.terrainBuf;
    this.binsBuf = resources.binsBuf;
    this.track = resources.track;
    this.setup = resources.setup;
    this.renderPositions = new Float32Array(this.N * 3);
    for (let i = 0; i < this.N; i++) this.renderPositions[i * 3 + 1] = -1000;
  }

  static async create(cfg: SimConfig): Promise<WebGpuSimEngine> {
    if (typeof navigator === 'undefined' || !navigator.gpu) {
      throw new Error('当前浏览器不支持 WebGPU（navigator.gpu 不可用）');
    }
    const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
    if (!adapter) throw new Error('未获取到 WebGPU 适配器');
    const device = await adapter.requestDevice();
    device.addEventListener?.('uncapturederror', (ev: Event) => {
      const e = (ev as GPUUncapturedErrorEvent).error;
      // 仅记录，不中断
      console.error('[WebGPU] uncaptured error:', e?.message);
    });

    const setup = buildGridSetup(cfg);
    const track = buildTrack(cfg);

    // 着色器编译与校验
    const module = device.createShaderModule({ code: SIM_WGSL, label: 'drift-sim' });
    const info = await module.getCompilationInfo();
    const errors = info.messages.filter((m) => m.type === 'error');
    if (errors.length > 0) {
      const log = errors.map((m) => `${m.lineNum}:${m.linePos} ${m.message}`).join('\n');
      device.destroy();
      throw new Error(`WGSL 编译失败：\n${log}`);
    }

    const uniformBuf = device.createBuffer({ size: UNIFORM_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST, label: 'uniforms' });
    const uniformData = new ArrayBuffer(UNIFORM_BYTES);
    const uniformView = new DataView(uniformData);

    const particlesBuf = device.createBuffer({
      size: cfg.spray.particleCount * PARTICLE_STRIDE,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
      label: 'particles',
    });
    const posOutBuf = device.createBuffer({
      size: cfg.spray.particleCount * 16,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
      label: 'pos-out',
    });
    const gridCells = setup.nx * setup.nz;
    const gridCountBuf = device.createBuffer({ size: gridCells * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC, label: 'grid-count' });
    const gridMassBuf = device.createBuffer({ size: gridCells * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC, label: 'grid-mass' });

    const dem = cfg.plot.dem;
    const terHeights = dem.heights instanceof Float32Array ? dem.heights : Float32Array.from(dem.heights);
    const terrainBuf = device.createBuffer({ size: terHeights.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST, label: 'terrain' });
    device.queue.writeBuffer(terrainBuf, 0, terHeights);

    const binData = new Float32Array(16 * 4);
    const nb = Math.min(16, cfg.nozzle.bins.length);
    for (let i = 0; i < nb; i++) {
      binData[i * 4 + 0] = cfg.nozzle.bins[i].loUm;
      binData[i * 4 + 1] = cfg.nozzle.bins[i].hiUm;
      binData[i * 4 + 2] = cfg.nozzle.bins[i].weight;
      binData[i * 4 + 3] = 0;
    }
    const binsBuf = device.createBuffer({ size: binData.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST, label: 'bins' });
    device.queue.writeBuffer(binsBuf, 0, binData);

    const bgl = device.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
        { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
        { binding: 4, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
        { binding: 5, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
        { binding: 6, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
      ],
    });
    const pipelineLayout = device.createPipelineLayout({ bindGroupLayouts: [bgl] });
    const pipeline = await device.createComputePipelineAsync({
      layout: pipelineLayout,
      compute: { module, entryPoint: 'main' },
      label: 'drift-pipeline',
    });

    const bindGroup = device.createBindGroup({
      layout: bgl,
      entries: [
        { binding: 0, resource: { buffer: uniformBuf } },
        { binding: 1, resource: { buffer: particlesBuf } },
        { binding: 2, resource: { buffer: posOutBuf } },
        { binding: 3, resource: { buffer: gridCountBuf } },
        { binding: 4, resource: { buffer: gridMassBuf } },
        { binding: 5, resource: { buffer: terrainBuf } },
        { binding: 6, resource: { buffer: binsBuf } },
      ],
    });

    const engine = new WebGpuSimEngine(cfg, device, {
      pipeline, bindGroup, uniformBuf, uniformData, uniformView,
      particlesBuf, posOutBuf, gridCountBuf, gridMassBuf, terrainBuf, binsBuf,
      track, setup,
    });
    engine.writeStaticUniforms();
    engine.resetGpuBuffers();
    return engine;
  }

  private setF32(name: string, v: number) {
    const e = UNIFORM_LAYOUT.find((x) => x.name === name)!;
    this.uniformView.setFloat32(e.offset, v, true);
  }
  private setU32(name: string, v: number) {
    const e = UNIFORM_LAYOUT.find((x) => x.name === name)!;
    this.uniformView.setUint32(e.offset, v >>> 0, true);
  }

  private writeStaticUniforms() {
    const cfg = this.cfg;
    const w = windVector(cfg.weather);
    this.setF32('dt', cfg.spray.dt);
    this.setF32('windX', w.x);
    this.setF32('windZ', w.z);
    this.setF32('windSpeed', cfg.weather.windSpeed);
    this.setF32('tempC', cfg.weather.tempC);
    this.setF32('humidity', cfg.weather.humidityPct);
    this.setU32('seedU', cfg.spray.seed);
    this.setF32('rotorRadius', cfg.aircraft.rotorRadiusM);
    this.setF32('downwashStrength', cfg.aircraft.downwashStrength);
    this.setF32('downwashWidth', cfg.aircraft.downwashWidth);
    this.setF32('ejectDown', cfg.spray.ejectDownMs);
    this.setF32('boomHalf', cfg.spray.swathM * 0.42);
    this.setF32('gridMinX', this.setup.minX);
    this.setF32('gridMinZ', this.setup.minZ);
    this.setF32('gridCell', this.setup.cell);
    this.setF32('terMinX', cfg.plot.dem.minX);
    this.setF32('terMinZ', cfg.plot.dem.minZ);
    this.setF32('terCell', cfg.plot.dem.cell);
    this.setF32('domainMinX', this.setup.domain.minX);
    this.setF32('domainMinZ', this.setup.domain.minZ);
    this.setF32('domainMaxX', this.setup.domain.maxX);
    this.setF32('domainMaxZ', this.setup.domain.maxZ);
    this.setF32('maxAge', MAX_AGE_S);
    this.setF32('evapK0', EVAP_K0);
    this.setF32('dMin', D_MIN_M);
    this.setF32('massUnitNg', MASS_UNIT_NG);
    this.setU32('particleCount', this.N);
    this.setU32('gridNx', this.setup.nx);
    this.setU32('gridNz', this.setup.nz);
    this.setU32('terNx', cfg.plot.dem.nx);
    this.setU32('terNz', cfg.plot.dem.nz);
    this.setU32('rotorCount', cfg.aircraft.rotorCount);
    this.setU32('binCount', Math.min(16, cfg.nozzle.bins.length));
  }

  /** 实时天气/参数更新（推演中拖滑块） */
  updateWeather() {
    const w = windVector(this.cfg.weather);
    this.setF32('windX', w.x);
    this.setF32('windZ', w.z);
    this.setF32('windSpeed', this.cfg.weather.windSpeed);
    this.setF32('tempC', this.cfg.weather.tempC);
    this.setF32('humidity', this.cfg.weather.humidityPct);
    this.setF32('dt', this.cfg.spray.dt);
  }

  private resetGpuBuffers() {
    const zeroP = new Uint8Array(this.N * PARTICLE_STRIDE);
    this.device.queue.writeBuffer(this.particlesBuf, 0, zeroP);
    const cells = this.setup.nx * this.setup.nz;
    const zeroG = new Uint8Array(cells * 4);
    this.device.queue.writeBuffer(this.gridCountBuf, 0, zeroG);
    this.device.queue.writeBuffer(this.gridMassBuf, 0, zeroG);
    for (let i = 0; i < this.N; i++) this.renderPositions[i * 3 + 1] = -1000;
  }

  reset(): void {
    this.time = 0;
    this.ticks = 0;
    this.landed = 0;
    this.evaporated = 0;
    this.outOfDomain = 0;
    this.posPending = false;
    this.resetGpuBuffers();
  }

  step(): void {
    if (this.disposed) return;
    this.updateWeather(); // 实时天气/步长
    const drone = sampleDrone(this.cfg, this.track, this.time);
    this.setF32('time', this.time);
    this.setF32('droneX', drone.x);
    this.setF32('droneY', drone.y);
    this.setF32('droneZ', drone.z);
    this.setF32('droneVX', drone.vx);
    this.setF32('droneVZ', drone.vz);
    this.setF32('droneSpeed', drone.speed);
    this.setF32('sprayOn', drone.spray ? 1 : 0);
    this.setU32('tick', this.ticks);
    this.device.queue.writeBuffer(this.uniformBuf, 0, this.uniformData);

    const enc = this.device.createCommandEncoder({ label: 'tick' });
    const pass = enc.beginComputePass();
    pass.setPipeline(this.pipeline);
    pass.setBindGroup(0, this.bindGroup);
    pass.dispatchWorkgroups(Math.ceil(this.N / 64));
    pass.end();
    this.device.queue.submit([enc.finish()]);

    this.time += this.cfg.spray.dt;
    this.ticks++;
  }

  /** 异步把位置缓冲读回并反交错到 renderPositions（每帧调用，内部节流） */
  pollReadback(): void {
    if (this.disposed || this.posPending) return;
    if (!this.posStaging) {
      this.posStaging = this.device.createBuffer({
        size: this.N * 16,
        usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
        label: 'pos-staging',
      });
    }
    const staging = this.posStaging;
    const enc = this.device.createCommandEncoder();
    enc.copyBufferToBuffer(this.posOutBuf, 0, staging, 0, this.N * 16);
    this.device.queue.submit([enc.finish()]);
    this.posPending = true;
    staging.mapAsync(GPUMapMode.READ).then(() => {
      try {
        const src = new Float32Array(staging.getMappedRange());
        const rp = this.renderPositions;
        for (let i = 0; i < this.N; i++) {
          rp[i * 3] = src[i * 4];
          rp[i * 3 + 1] = src[i * 4 + 1];
          rp[i * 3 + 2] = src[i * 4 + 2];
        }
      } catch {
        // 映射范围失效等，忽略本帧
      } finally {
        staging.unmap();
        this.posPending = false;
      }
    }).catch(() => {
      this.posPending = false;
    });
  }

  async readGrid(): Promise<GridRaw> {
    const nx = this.setup.nx;
    const nz = this.setup.nz;
    const cells = nx * nz;
    const countStage = this.device.createBuffer({ size: cells * 4, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
    const massStage = this.device.createBuffer({ size: cells * 4, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
    const enc = this.device.createCommandEncoder();
    enc.copyBufferToBuffer(this.gridCountBuf, 0, countStage, 0, cells * 4);
    enc.copyBufferToBuffer(this.gridMassBuf, 0, massStage, 0, cells * 4);
    this.device.queue.submit([enc.finish()]);
    await Promise.all([countStage.mapAsync(GPUMapMode.READ), massStage.mapAsync(GPUMapMode.READ)]);
    const count = new Uint32Array(cells);
    const massNg = new Uint32Array(cells);
    count.set(new Uint32Array(countStage.getMappedRange()));
    massNg.set(new Uint32Array(massStage.getMappedRange()));
    countStage.unmap();
    massStage.unmap();
    countStage.destroy();
    massStage.destroy();
    // 统计落地数
    let landed = 0;
    for (let i = 0; i < cells; i++) landed += count[i];
    this.landed = landed;
    return {
      nx, nz, minX: this.setup.minX, minZ: this.setup.minZ, cell: this.setup.cell,
      count, massNg,
    };
  }

  async checksum(): Promise<string> {
    const raw = await this.readGrid();
    return gridChecksum(raw);
  }

  async benchmark(ticks = 60): Promise<EngineTiming> {
    this.reset();
    for (let i = 0; i < 10; i++) this.step();
    await this.device.queue.onSubmittedWorkDone();
    const samples: number[] = [];
    for (let i = 0; i < ticks; i++) {
      const t0 = performance.now();
      this.step();
      await this.device.queue.onSubmittedWorkDone();
      samples.push(performance.now() - t0);
    }
    samples.sort((a, b) => a - b);
    const avg = samples.reduce((s, x) => s + x, 0) / samples.length;
    return {
      avgMs: avg,
      p95Ms: samples[Math.min(samples.length - 1, Math.floor(samples.length * 0.95))],
      maxMs: samples[samples.length - 1],
      samples: ticks,
    };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    try {
      this.posStaging?.destroy();
      this.uniformBuf.destroy();
      this.particlesBuf.destroy();
      this.posOutBuf.destroy();
      this.gridCountBuf.destroy();
      this.gridMassBuf.destroy();
      this.terrainBuf.destroy();
      this.binsBuf.destroy();
      this.device.destroy();
    } catch {
      // ignore
    }
  }

  async flush(): Promise<void> {
    if (!this.disposed) await this.device.queue.onSubmittedWorkDone();
  }
}
