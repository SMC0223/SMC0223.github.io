(function () {
  const number = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;
  const integer = /^[+-]?\d+$/;

  // The C program supplies a configuration, not motor samples. Simulation is separate.
  function parseConfig(stdout) {
    if (typeof stdout !== 'string' || stdout.length > 400000) throw Error('출력 크기 확인 필요');
    const lines = stdout.split(/\r?\n/).map(line => line.trim().split(/\s+/)).filter(parts => parts[0] === 'MOTOR_CONFIG');
    if (lines.length !== 1) throw Error('MOTOR_CONFIG 설정 한 줄 출력 필요');
    const parts = lines[0];
    if (parts.length !== 7 || !integer.test(parts[1]) || parts.slice(2).some(value => !number.test(value))) throw Error('MOTOR_CONFIG 형식: ID Kp Ki Kd 목표 위치 시작 위치');
    const [id, kp, ki, kd, target, startPosition] = parts.slice(1).map(Number);
    if (![id, kp, ki, kd, target, startPosition].every(Number.isFinite)) throw Error('유한한 숫자 출력 필요');
    if (id < 0 || id > 252) throw Error('ID는 0~252 범위 필요');
    if (kp < 0 || kp > 10 || ki < 0 || ki > 5 || kd < 0 || kd > 5) throw Error('게인 범위: Kp 0~10, Ki·Kd 0~5');
    if (target < -3 || target > 3) throw Error('목표 위치는 -3~3 rad 범위 필요');
    if (startPosition < -3 || startPosition > 3) throw Error('시작 위치는 -3~3 rad 범위 필요');
    return { id, kp, ki, kd, target, startPosition };
  }

  // Idealized plant: J=.05, b=.1, constant external load .6 N·m, 4096 counts/rev.
  function simulate(config) {
    const dt = 0.02, turn = 2 * Math.PI, loadTorque = 0.6;
    let angle = config.startPosition, velocity = 0, integral = 0;
    const rawStart = angle * 4096 / turn;
    const startEncoder = rawStart < 0 ? -Math.round(-rawStart) : Math.round(rawStart);
    let previousError = config.target - startEncoder * turn / 4096;
    const frames = [];
    for (let i = 0; i < 200; i++) {
      // Math.round differs from C lround for negative half-integers.
      const raw = angle * 4096 / turn;
      const encoder = raw < 0 ? -Math.round(-raw) : Math.round(raw);
      const position = encoder * turn / 4096;
      const error = config.target - position;
      integral += error * dt;
      const derivative = (error - previousError) / dt;
      const torque = config.kp * error + config.ki * integral + config.kd * derivative;
      previousError = error;
      if (![angle, velocity, torque, integral].every(Number.isFinite) || Math.max(Math.abs(angle), Math.abs(velocity), Math.abs(torque)) > 1e6) throw Error('운동 계산이 발산함 · 게인 조정 필요');
      frames.push({ t: i * dt, angle, velocity, encoder, torque, target: config.target, id: config.id });
      const acceleration = (torque - 0.1 * velocity - loadTorque) / 0.05;
      angle += velocity * dt;
      velocity += acceleration * dt;
    }
    return frames;
  }

  function initialize(lab) {
    const section = lab.closest('section');
    const runner = section?.querySelector('[data-c-runner]');
    if (!runner) return;
    const editor = runner.querySelector('[data-code]');
    const input = runner.querySelector('[data-stdin]');
    const get = name => lab.querySelector(`[data-motor-${name}]`);
    let frames = null, chartScale = null, timer = null, epoch = 0, elapsed = 0, revision = 0, startRevision = -1;
    function status(message, state = 'idle') { get('status').textContent = message; lab.dataset.state = state; }
    function stop() { if (timer !== null) cancelAnimationFrame(timer); timer = null; }
    function format(value) { return Math.abs(value) < 0.0005 ? '0.00' : value.toFixed(2); }
    function chartNumber(value) {
      return Math.abs(value) >= 10000 ? value.toExponential(1) : format(value);
    }
    function prepareChart() {
      const positions = frames.map(frame => frame.angle);
      positions.push(0, frames[0].target);
      const min = Math.min(...positions), max = Math.max(...positions);
      const margin = Math.max(0.1, (max - min) * 0.1);
      const low = min - margin, high = max + margin;
      const duration = frames.at(-1).t - frames[0].t;
      const x = time => 54 + 329 * (time - frames[0].t) / duration;
      const y = position => 150 - 122 * (position - low) / (high - low);
      chartScale = { x, y };
      get('chart-high').textContent = chartNumber(high);
      get('chart-mid').textContent = chartNumber((high + low) / 2);
      get('chart-low').textContent = chartNumber(low);
      get('chart-end').textContent = format(duration);
      const goalY = y(frames[0].target).toFixed(2);
      get('chart-goal').setAttribute('d', `M 54 ${goalY} H 383`);
      get('chart-point').setAttribute('visibility', 'visible');
    }
    function paintChart(frame) {
      if (!chartScale || !frames) return;
      const { x, y } = chartScale;
      const points = frames.filter(sample => sample.t <= frame.t)
        .map(sample => `${x(sample.t).toFixed(2)} ${y(sample.angle).toFixed(2)}`);
      points.push(`${x(frame.t).toFixed(2)} ${y(frame.angle).toFixed(2)}`);
      get('chart-trace').setAttribute('d', `M ${points.join(' L ')}`);
      get('chart-point').setAttribute('cx', x(frame.t).toFixed(2));
      get('chart-point').setAttribute('cy', y(frame.angle).toFixed(2));
    }
    function paint(frame) {
      // SVG y increases downward; mathematical positive angles are counterclockwise.
      const degrees = radians => -(radians * 180 / Math.PI) % 360;
      get('rotor').setAttribute('transform', `rotate(${degrees(frame.angle)} 305 112)`);
      get('target').setAttribute('transform', `rotate(${degrees(frame.target)} 305 112)`);
      get('values').textContent = `ID ${frame.id} · t ${format(frame.t)} s · θ ${format(frame.angle)} rad · 목표 ${format(frame.target)} rad · encoder ${frame.encoder} · τ ${format(frame.torque)} N·m`;
      paintChart(frame);
    }
    function clear(message) {
      stop(); frames = null; chartScale = null; elapsed = 0;
      paint({ t: 0, angle: 0, velocity: 0, encoder: 0, torque: 0, target: 0 });
      get('chart-goal').setAttribute('d', ''); get('chart-trace').setAttribute('d', '');
      get('chart-point').setAttribute('visibility', 'hidden');
      for (const name of ['chart-high', 'chart-mid', 'chart-low', 'chart-end']) get(name).textContent = '—';
      get('values').textContent = '시간 · 각도 · 엔코더 · 토크: 실행 결과 대기';
      get('play').disabled = true; get('reset').disabled = true; get('play').textContent = '재생'; status(message);
    }
    function drawFrame(time) {
      let lo = 0, hi = frames.length - 1;
      while (lo < hi) { const mid = Math.ceil((lo + hi) / 2); if (frames[mid].t <= time) lo = mid; else hi = mid - 1; }
      const left = frames[lo], right = frames[lo + 1];
      if (!right) return paint(left);
      const alpha = (time - left.t) / (right.t - left.t);
      paint({ ...left, t: time, angle: left.angle * (1 - alpha) + right.angle * alpha });
    }
    function animate(now) {
      if (!frames) return;
      const duration = frames.at(-1).t - frames[0].t;
      elapsed = Math.min(duration, (now - epoch) / 1000);
      drawFrame(frames[0].t + elapsed);
      if (elapsed >= duration) { stop(); get('play').textContent = '다시 재생'; status('재생 완료', 'success'); }
      else timer = requestAnimationFrame(animate);
    }
    function play() {
      if (!frames) return;
      if (elapsed >= frames.at(-1).t - frames[0].t) elapsed = 0;
      epoch = performance.now() - elapsed * 1000;
      get('play').textContent = '일시 정지'; status('재생 중', 'running');
      timer = requestAnimationFrame(animate);
    }
    get('play').addEventListener('click', () => {
      if (timer !== null) { stop(); get('play').textContent = '재생'; status('일시 정지'); } else play();
    });
    get('reset').addEventListener('click', () => { if (!frames) return; stop(); elapsed = 0; paint(frames[0]); get('play').textContent = '재생'; status('처음 위치'); });
    const invalidate = () => { revision++; clear('코드 또는 입력 수정됨 · 다시 실행 필요'); };
    editor.addEventListener('input', invalidate);
    input?.addEventListener('input', invalidate);
    runner.addEventListener('c-runner:start', () => { startRevision = revision; clear('C 코드 실행 중 · 결과 대기'); });
    runner.addEventListener('c-runner:complete', event => {
      const result = event.detail;
      if (revision !== startRevision || result.source !== editor.value || result.input !== (input?.value || '')) return clear('코드 또는 입력 변경됨 · 다시 실행 필요');
      if (!result.success) return clear('실행 실패 · 컴파일러 출력 확인');
      try { frames = simulate(parseConfig(result.stdout)); prepareChart(); elapsed = 0; get('play').disabled = false; get('reset').disabled = false; paint(frames[0]); play(); }
      catch (error) { clear(error.message); lab.dataset.state = 'error'; }
    });
    globalThis.Reveal?.on('slidechanged', event => { if (!event.currentSlide.contains(lab) && timer !== null) { stop(); get('play').textContent = '재생'; status('슬라이드 전환으로 일시 정지'); } });
    document.addEventListener('visibilitychange', () => { if (document.hidden && timer !== null) { stop(); get('play').textContent = '재생'; status('화면 전환으로 일시 정지'); } });
  }
  globalThis.Week11MotorSimulation = { parseConfig, simulate, initialize };
  if (typeof document !== 'undefined') document.querySelectorAll('[data-week11-motor-sim]').forEach(initialize);
})();
