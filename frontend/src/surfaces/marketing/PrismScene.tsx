import { useEffect, useMemo, useRef } from "react";
import { Canvas, useFrame, useThree } from "@react-three/fiber";
import { Environment, Lightformer, MeshTransmissionMaterial } from "@react-three/drei";
import * as THREE from "three";

/** The rays leaving the prism: the angle each fans out at, and its colour. */
const RAYS = [
  { angle: 0.3, color: "#a9e3ff" },
  { angle: 0.16, color: "#69c5ff" },
  { angle: 0.02, color: "#6799ff" },
  { angle: -0.12, color: "#8292ff" },
  { angle: -0.26, color: "#b6a0ff" },
];
// The backdrop repeats the CSS colour the hero's canvas sits on, in each theme.
const BACKDROP = { dark: "#121728", light: "#e7edfc" };
const BEAM_LENGTH = 16;
const SIDE = 2.3;
const CHAMFER = 0.2;
// The slab stands on a corner, so the beam meets it half a diagonal left of centre.
const CORNER = SIDE / Math.SQRT2;
// The drawing set into the page stands further back than the hero's prism, so there is room around it.
const INSET_DISTANCE = 12.5;

// A ray's plane starts at the prism and runs along +x, so turning its mesh swings the ray about the prism.
const beamVertex = /* glsl */ `
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position.x + 0.5, position.yz, 1.0);
  }
`;

// A ray: a hot core inside a soft glow, with pulses of light travelling along it. x runs away from the prism.
const beamFragment = /* glsl */ `
  uniform vec3 uColor;
  uniform float uTime;
  uniform float uPhase;
  uniform float uInbound;
  uniform float uLight;
  varying vec2 vUv;

  void main() {
    float u = vUv.x;
    float spread = mix(mix(0.22, 1.0, u), 0.26, uInbound);
    float d = (vUv.y - 0.5) * 2.0 / spread;
    float core = exp(-d * d * 90.0);
    float glow = exp(-d * d * 5.0) * smoothstep(1.0, 0.6, abs(vUv.y - 0.5) * 2.0);
    float fade = mix(pow(1.0 - u, 1.7), smoothstep(1.0, 0.75, u), uInbound);
    float travel = fract(u * 3.2 + mix(-1.0, 1.0, uInbound) * uTime * 0.32 + uPhase);
    float pulse = exp(-pow((travel - 0.5) * 7.0, 2.0));
    float strength = (core * (0.7 + pulse) + glow * (0.09 + pulse * 0.12)) * fade;

    vec3 lit = uColor * strength + vec3(1.0) * core * fade * (0.3 + pulse * 0.6);
    vec4 onDark = vec4(lit, 1.0);
    vec4 onLight = vec4(uColor * 0.42, min(strength * 1.15, 1.0));
    gl_FragColor = mix(onDark, onLight, uLight);
    #include <colorspace_fragment>
  }
`;

type Shared = { time: { value: number }; light: boolean };
type SceneProps = { light: boolean; running: boolean };

/** How far a canvas has scrolled through the window: 0 as it enters at the foot, 1 as it leaves at the top. */
function scrollProgress(canvas: HTMLElement) {
  const box = canvas.getBoundingClientRect();
  return THREE.MathUtils.clamp(1 - box.bottom / (window.innerHeight + box.height), 0, 1);
}

/** Moves `from` toward `to` at a pace that does not depend on the frame rate. */
const approach = (from: number, to: number, step: number) => from + (to - from) * (1 - Math.exp(-step * 4));

function Beam({ color, phase, inbound = false, shared, meshRef }: {
  color: string;
  phase: number;
  inbound?: boolean;
  shared: Shared;
  meshRef: (mesh: THREE.Mesh | null) => void;
}) {
  const uniforms = useMemo(() => ({
    uColor: { value: new THREE.Color(color) },
    uTime: shared.time,
    uPhase: { value: phase },
    uInbound: { value: inbound ? 1 : 0 },
    uLight: { value: 0 },
  }), [color, phase, inbound, shared.time]);

  return (
    <mesh ref={meshRef} position-x={-CORNER} scale={[BEAM_LENGTH, inbound ? 0.5 : 0.7, 1]} rotation-z={inbound ? Math.PI : 0}>
      <planeGeometry args={[1, 1]} />
      <shaderMaterial
        uniforms={uniforms}
        uniforms-uLight-value={shared.light ? 1 : 0}
        vertexShader={beamVertex}
        fragmentShader={beamFragment}
        blending={shared.light ? THREE.NormalBlending : THREE.AdditiveBlending}
        transparent
        depthTest={false}
        depthWrite={false}
      />
    </mesh>
  );
}

// A square slab of glass with wide chamfered edges, stood on one corner.
function prismGeometry() {
  const half = SIDE / 2 - CHAMFER;
  const outline = new THREE.Shape([[-half, -half], [half, -half], [half, half], [-half, half]].map(([x, y]) => new THREE.Vector2(x, y)));
  return new THREE.ExtrudeGeometry(outline, { depth: 0.22, bevelSize: CHAMFER, bevelThickness: 0.16, bevelSegments: 1 })
    .center()
    .rotateZ(Math.PI / 4);
}

/** A solid and the hairlines along its edges, freed when the scene goes. `build` must keep its identity between renders. */
function useSolid(build: () => THREE.BufferGeometry) {
  const geometry = useMemo(build, [build]);
  const edges = useMemo(() => new THREE.EdgesGeometry(geometry, 20), [geometry]);
  useEffect(() => () => { geometry.dispose(); edges.dispose(); }, [geometry, edges]);
  return { geometry, edges };
}

/** The studio the glass reflects: baked once, never fetched. */
function Studio({ light }: { light: boolean }) {
  return (
    <Environment resolution={128} frames={1}>
      <Lightformer form="rect" intensity={light ? 3 : 2} position={[0, 6, 1]} rotation-x={Math.PI / 2} scale={[8, 1.5, 1]} />
      <Lightformer form="rect" intensity={2.5} position={[-6, 0, 2]} rotation-y={Math.PI / 2} scale={[1.4, 6, 1]} />
      <Lightformer form="rect" intensity={1.8} color="#6799ff" position={[6, 0, 2]} rotation-y={-Math.PI / 2} scale={[1.4, 6, 1]} />
      <Lightformer form="rect" intensity={0.35} color="#c4ddff" position={[0, 0, 9]} scale={[14, 10, 1]} />
      {/* Two panels behind the camera: the faces turned toward the viewer sweep through them as the glass turns. */}
      <Lightformer form="rect" intensity={light ? 1.6 : 1.3} position={[-4, 2.5, 8]} rotation-y={Math.PI} scale={[2.2, 6, 1]} />
      <Lightformer form="rect" intensity={1.1} color="#8ba9ff" position={[4.5, -2, 8]} rotation-y={Math.PI} scale={[1.6, 5, 1]} />
    </Environment>
  );
}

/** A piece of glass, with a hairline on every edge to keep it readable when no studio light is reflecting in it. */
function Glass({ geometry, edges, light }: ReturnType<typeof useSolid> & { light: boolean }) {
  return (
    <mesh geometry={geometry} renderOrder={1}>
      <lineSegments geometry={edges} renderOrder={2}>
        <lineBasicMaterial
          color={light ? "#2849b7" : "#ccddff"}
          opacity={light ? 0.45 : 0.3}
          blending={light ? THREE.NormalBlending : THREE.AdditiveBlending}
          transparent
          depthWrite={false}
        />
      </lineSegments>
      {/* Real transmission: the rays inside the glass bend with it and split into colour at its edges. */}
      <MeshTransmissionMaterial
        samples={8}
        backside
        backsideThickness={0.2}
        thickness={0.5}
        ior={1.5}
        chromaticAberration={0.05}
        anisotropicBlur={0}
        roughness={0}
        clearcoat={1}
        clearcoatRoughness={0}
        envMapIntensity={light ? 1.2 : 1.8}
        color={light ? "#f3f7ff" : "#ecf3ff"}
        attenuationColor="#6799ff"
        attenuationDistance={light ? 3 : 6}
      />
    </mesh>
  );
}

function Scene({ light, running }: SceneProps) {
  const width = useThree((state) => state.viewport.width);
  const x = Math.max(width * 0.17, 0.4);
  const time = useMemo(() => ({ value: 0 }), []);
  const shared = { time, light };
  const prism = useSolid(prismGeometry);
  const tilt = useRef<THREE.Group>(null);
  const inbound = useRef<THREE.Mesh | null>(null);
  const rays = useRef<(THREE.Mesh | null)[]>([]);
  const pointer = useRef({ x: 0, y: 0, targetX: 0, targetY: 0 });

  useEffect(() => {
    if (!running) return;
    const follow = (event: PointerEvent) => {
      pointer.current.targetX = (event.clientX / window.innerWidth) * 2 - 1;
      pointer.current.targetY = 1 - (event.clientY / window.innerHeight) * 2;
    };
    window.addEventListener("pointermove", follow, { passive: true });
    return () => window.removeEventListener("pointermove", follow);
  }, [running]);

  useFrame((_, delta) => {
    const step = Math.min(delta, 0.1);
    const p = pointer.current;
    p.x = approach(p.x, p.targetX, step);
    p.y = approach(p.y, p.targetY, step);
    time.value += step;

    // The slab sways on its own and leans toward the pointer.
    tilt.current?.rotation.set(-p.y * 0.22 + Math.sin(time.value * 0.5) * 0.04, p.x * 0.3 + Math.sin(time.value * 0.33) * 0.16, 0);
    // The pointer turns the prism, so the fan of rays opens, closes and swings with it.
    rays.current.forEach((ray, index) => {
      if (ray) ray.rotation.z = RAYS[index].angle * (1 + p.x * 0.35) + p.y * 0.1;
    });
    if (inbound.current) inbound.current.rotation.z = Math.PI - p.y * 0.05;
  });

  return (
    <>
      <color attach="background" args={[light ? BACKDROP.light : BACKDROP.dark]} />
      <Studio light={light} />
      <group position-x={x}>
        <Beam color="#e9f1ff" phase={0.4} inbound shared={shared} meshRef={(mesh) => { inbound.current = mesh; }} />
        {RAYS.map((ray, index) => (
          <Beam key={ray.color} color={ray.color} phase={index * 0.23} shared={shared} meshRef={(mesh) => { rays.current[index] = mesh; }} />
        ))}
        <group ref={tilt}>
          <Glass {...prism} light={light} />
        </group>
      </group>
    </>
  );
}

/** The hero's art: a glass prism that splits one beam into five and leans toward the pointer. Still when `running` is false. */
export default function PrismScene({ light, running }: SceneProps) {
  return (
    <Canvas
      flat
      dpr={[1, 2]}
      frameloop={running ? "always" : "demand"}
      camera={{ position: [0, 0, 10], fov: 30 }}
      role="img"
      aria-label="A glass prism splits one beam of light into five coloured rays."
    >
      <Scene light={light} running={running} />
    </Canvas>
  );
}

// The blueprint's three plates, from back to front, and how far apart they end up.
const PLATES = [-1, 0, 1];
const PLATE_GAP = 2.3;
// How far the plates have opened when the drawing holds still.
const PLATES_AT_REST = 0.55;
// Guide lines through the slab's four corners, from the back plate to the front one.
const GUIDES = new Float32Array([[CORNER, 0], [-CORNER, 0], [0, CORNER], [0, -CORNER]].flatMap(([x, y]) => [x, y, -1, x, y, 1]));

function Blueprint({ light, running }: SceneProps) {
  const { geometry, edges } = useSolid(prismGeometry);
  const canvas = useThree((state) => state.gl.domElement);
  const turn = useRef<THREE.Group>(null);
  const plates = useRef<(THREE.Group | null)[]>([]);
  const guides = useRef<THREE.LineSegments>(null);
  const open = useRef(running ? 0 : PLATES_AT_REST);
  const time = useRef(0);
  const color = light ? "#2849b7" : "#8ba9ff";

  useFrame((_, delta) => {
    if (running) {
      const step = Math.min(delta, 0.1);
      time.current += step;
      open.current = approach(open.current, scrollProgress(canvas), step);
    }
    const gap = open.current * PLATE_GAP;
    plates.current.forEach((plate, index) => {
      if (plate) plate.position.z = PLATES[index] * gap;
    });
    if (guides.current) guides.current.scale.z = gap;
    turn.current?.rotation.set(0.3 + Math.sin(time.current * 0.5) * 0.03, -1.15 + open.current * 1.1 + Math.sin(time.current * 0.33) * 0.06, 0);
  });

  return (
    <group ref={turn}>
      {PLATES.map((plate, index) => (
        <group key={plate} ref={(group) => { plates.current[index] = group; }}>
          <lineSegments geometry={edges}>
            <lineBasicMaterial color={color} opacity={plate ? 0.55 : 1} transparent depthWrite={false} />
          </lineSegments>
          <mesh geometry={geometry}>
            <meshBasicMaterial color={color} opacity={0.07} transparent depthWrite={false} />
          </mesh>
        </group>
      ))}
      <lineSegments ref={guides}>
        <bufferGeometry>
          <bufferAttribute attach="attributes-position" args={[GUIDES, 3]} />
        </bufferGeometry>
        <lineBasicMaterial color={color} opacity={0.35} transparent depthWrite={false} />
      </lineSegments>
    </group>
  );
}

/** The prism as a line drawing. Its three plates pull apart as it scrolls up the window. */
export function PrismBlueprint({ light, running }: SceneProps) {
  return (
    <Canvas flat dpr={[1, 2]} frameloop={running ? "always" : "demand"} camera={{ position: [0, 0, INSET_DISTANCE], fov: 30 }}>
      <Blueprint light={light} running={running} />
    </Canvas>
  );
}
