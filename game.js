// --- INITIALIZATION ---
const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(75, window.innerWidth / window.innerHeight, 0.1, 1000);
const renderer = new THREE.WebGLRenderer({ antialias: true });
renderer.setSize(window.innerWidth, window.innerHeight);
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
document.body.appendChild(renderer.domElement);

// --- LIGHTING ---
const DEFAULT_LIGHT = { x: 5, y: 5, z: 5, intensity: 1.5, ambient: 0.5, color: '#ffffff' };
const mainLight = new THREE.PointLight(0xffffff, DEFAULT_LIGHT.intensity, 100);
mainLight.position.set(DEFAULT_LIGHT.x, DEFAULT_LIGHT.y, DEFAULT_LIGHT.z);
scene.add(mainLight);

// Slider value k (0-3) maps to ambient intensity k * 0.4 (default 0.5 ~ the original dim fill)
const ambientLight = new THREE.AmbientLight(0xffffff, 0);
const setAmbient = (k) => { ambientLight.intensity = k * 0.4; };
setAmbient(DEFAULT_LIGHT.ambient);
scene.add(ambientLight);

// Small glowing marker showing where the light is
const lightMarker = new THREE.Mesh(
    new THREE.SphereGeometry(0.12, 16, 16),
    new THREE.MeshBasicMaterial({ color: 0xffffff })
);
scene.add(lightMarker);

// --- THE OBJECT ---
// `player` is a pivot group; the default shape or any loaded model lives inside it.
const player = new THREE.Group();
scene.add(player);

const defaultMesh = new THREE.Mesh(
    new THREE.IcosahedronGeometry(1.5, 0),
    new THREE.MeshStandardMaterial({ color: 0x00ffcc, roughness: 0.35, metalness: 0.3 })
);
player.add(defaultMesh);

let loadedModel = null;   // current uploaded model (or null)
let mixer = null;         // animation mixer for animated glTF
const clock = new THREE.Clock();

camera.position.z = 6;

// --- STATE & INPUTS ---
let autoRotate = true;
const rotateSpeed = 0.06;
const keys = {};
const $ = (id) => document.getElementById(id);
const uiStatus = $('status');
const colorPicker = $('colorPicker');
const tintModel = $('tintModel');
const loadStatus = $('loadStatus');

let isDragging = false;
let previousMousePosition = { x: 0, y: 0 };

function toRadians(angle) { return angle * (Math.PI / 180); }

// --- LIGHT CONTROLS ---
const sliders = {
    x: $('lightX'), y: $('lightY'), z: $('lightZ'),
    i: $('lightI'), a: $('ambientI')
};

function syncLightUI() {
    sliders.x.value = mainLight.position.x; $('lightXVal').textContent = mainLight.position.x.toFixed(1);
    sliders.y.value = mainLight.position.y; $('lightYVal').textContent = mainLight.position.y.toFixed(1);
    sliders.z.value = mainLight.position.z; $('lightZVal').textContent = mainLight.position.z.toFixed(1);
    lightMarker.position.copy(mainLight.position);
}

['x', 'y', 'z'].forEach((axis) => {
    sliders[axis].addEventListener('input', (e) => {
        mainLight.position[axis] = parseFloat(e.target.value);
        syncLightUI();
    });
});
sliders.i.addEventListener('input', (e) => {
    mainLight.intensity = parseFloat(e.target.value);
    $('lightIVal').textContent = mainLight.intensity.toFixed(1);
});
sliders.a.addEventListener('input', (e) => {
    const k = parseFloat(e.target.value);
    setAmbient(k);
    $('ambientIVal').textContent = k.toFixed(1);
});
const onLightColor = (e) => {
    mainLight.color.set(e.target.value);
    lightMarker.material.color.set(e.target.value);
};
$('lightColor').addEventListener('input', onLightColor);
$('lightColor').addEventListener('change', onLightColor);   // some browsers only fire this on close
$('showLight').addEventListener('change', (e) => { lightMarker.visible = e.target.checked; });
$('resetLightBtn').addEventListener('click', () => {
    mainLight.position.set(DEFAULT_LIGHT.x, DEFAULT_LIGHT.y, DEFAULT_LIGHT.z);
    mainLight.intensity = DEFAULT_LIGHT.intensity;
    mainLight.color.set(DEFAULT_LIGHT.color);
    lightMarker.material.color.set(DEFAULT_LIGHT.color);
    sliders.i.value = DEFAULT_LIGHT.intensity; $('lightIVal').textContent = DEFAULT_LIGHT.intensity.toFixed(1);
    sliders.a.value = DEFAULT_LIGHT.ambient;   $('ambientIVal').textContent = DEFAULT_LIGHT.ambient.toFixed(1);
    setAmbient(DEFAULT_LIGHT.ambient);
    $('lightColor').value = DEFAULT_LIGHT.color;
    syncLightUI();
});
syncLightUI();

// --- COLOR HANDLING ---
function forEachMaterial(root, fn) {
    root.traverse((o) => {
        if (!o.isMesh) return;
        (Array.isArray(o.material) ? o.material : [o.material]).forEach(fn);
    });
}

function applyColor(hex) {
    if (!loadedModel) {
        defaultMesh.material.color.set(hex);
    } else if (tintModel.checked) {
        forEachMaterial(loadedModel, (m) => m.color && m.color.set(hex));
    }
}

function restoreModelColors() {
    if (!loadedModel) return;
    forEachMaterial(loadedModel, (m) => {
        if (m.color && m.userData.origColor) m.color.copy(m.userData.origColor);
    });
}

colorPicker.addEventListener('input', (e) => applyColor(e.target.value));
tintModel.addEventListener('change', () => {
    if (tintModel.checked) applyColor(colorPicker.value);
    else restoreModelColors();
});

// --- MODEL LOADING ---
const ext = (name) => name.split('.').pop().toLowerCase();

const MODEL_RADIUS = 1.5;      // loaded models are scaled to this bounding radius (same as the default shape)
const DEFAULT_CAM_Z = 6;
let zoomMin = 2, zoomMax = 30;
let animClips = [];

// Collect world-space vertex positions (flat x,y,z list). Skinned meshes are measured in their
// CURRENT animated pose, so bones/armatures with odd scales are handled correctly.
function samplePoints(object, perMeshCap, out) {
    object.updateMatrixWorld(true);
    const v = new THREE.Vector3();
    object.traverse((o) => {
        if (!o.isMesh || !o.visible || !o.geometry.attributes.position) return;
        const pos = o.geometry.attributes.position;
        const skinned = o.isSkinnedMesh && o.skeleton && o.geometry.attributes.skinIndex;
        const stride = Math.max(1, Math.ceil(pos.count / perMeshCap));
        for (let i = 0; i < pos.count; i += stride) {
            if (skinned) o.boneTransform(i, v); else v.fromBufferAttribute(pos, i);
            v.applyMatrix4(o.matrixWorld);
            out.push(v.x, v.y, v.z);
        }
    });
}

// Auto-size: measure the model (across the whole animation clip, if any), then scale + move the
// wrapper so the model is centered and its farthest point is MODEL_RADIUS from the origin.
function fitModel(wrapper, object, clip) {
    wrapper.scale.set(1, 1, 1);
    wrapper.position.set(0, 0, 0);
    player.updateMatrixWorld(true);

    const pts = [];
    if (clip && mixer) {
        const steps = 24;
        for (let k = 0; k < steps; k++) {
            mixer.setTime(clip.duration * k / steps);
            samplePoints(object, 1500, pts);
        }
    } else {
        samplePoints(object, 100000, pts);
    }

    const min = new THREE.Vector3(Infinity, Infinity, Infinity);
    const max = new THREE.Vector3(-Infinity, -Infinity, -Infinity);
    for (let i = 0; i < pts.length; i += 3) {
        min.x = Math.min(min.x, pts[i]);     max.x = Math.max(max.x, pts[i]);
        min.y = Math.min(min.y, pts[i + 1]); max.y = Math.max(max.y, pts[i + 1]);
        min.z = Math.min(min.z, pts[i + 2]); max.z = Math.max(max.z, pts[i + 2]);
    }
    if (!pts.length) return;
    const center = min.clone().add(max).multiplyScalar(0.5);
    let maxDistSq = 0;
    for (let i = 0; i < pts.length; i += 3) {
        const dx = pts[i] - center.x, dy = pts[i + 1] - center.y, dz = pts[i + 2] - center.z;
        maxDistSq = Math.max(maxDistSq, dx * dx + dy * dy + dz * dz);
    }
    const s = MODEL_RADIUS / (Math.sqrt(maxDistSq) || 1);
    wrapper.scale.setScalar(s);
    wrapper.position.copy(center).multiplyScalar(-s);
}

// Place the camera so a sphere of radius r is fully visible in the part of the screen the menu isn't covering.
function fitCameraToRadius(r) {
    const w = window.innerWidth, h = window.innerHeight;
    const covered = (w > 700) ? $('ui').offsetWidth + 12 : 0;
    const vHalf = toRadians(camera.fov / 2);
    const hHalf = Math.atan(Math.tan(vHalf) * Math.max(w - covered, 100) / h);
    const dist = r / Math.sin(Math.min(vHalf, hHalf));
    camera.position.z = dist;
    zoomMin = 1;
    zoomMax = Math.max(30, dist * 4);
}

// --- ANIMATION UI (built here so only this file changes) ---
const animBox = document.createElement('div');
animBox.style.display = 'none';
animBox.innerHTML =
    '<select id="animSelect" style="width:100%;box-sizing:border-box;padding:4px;background:#000;color:#00ffcc;' +
    'border:1px solid #00ffcc;border-radius:5px;font-size:1em;"></select>' +
    '<label class="check"><input type="checkbox" id="animPlay" checked> Play animation</label>';
loadStatus.parentElement.insertBefore(animBox, loadStatus);
const animSelect = animBox.querySelector('#animSelect');
const animPlay = animBox.querySelector('#animPlay');

function playClip(index) {
    if (!mixer || !animClips[index] || !loadedModel) return;
    mixer.stopAllAction();
    const clip = animClips[index];
    mixer.clipAction(clip).reset().play();
    fitModel(loadedModel, loadedModel.children[0], clip);   // size to this clip's full range of motion
    mixer.clipAction(clip).reset().play();                  // restart from frame 0 after measuring
    fitCameraToRadius(MODEL_RADIUS * 1.35);
}

animSelect.addEventListener('change', () => { playClip(parseInt(animSelect.value, 10)); animSelect.blur(); });
animPlay.addEventListener('change', () => { if (mixer) mixer.timeScale = animPlay.checked ? 1 : 0; animPlay.blur(); });

function setLoadStatus(msg, isError) {
    loadStatus.textContent = msg;
    loadStatus.style.color = isError ? '#ff6b6b' : '#7aa';
}

function disposeModel(root) {
    root.traverse((o) => {
        if (!o.isMesh) return;
        o.geometry && o.geometry.dispose();
        (Array.isArray(o.material) ? o.material : [o.material]).forEach((m) => {
            for (const key in m) { if (m[key] && m[key].isTexture) m[key].dispose(); }
            m.dispose();
        });
    });
}

function clearModel() {
    if (mixer) { mixer.stopAllAction(); mixer = null; }
    animClips = [];
    animBox.style.display = 'none';
    if (loadedModel) {
        player.remove(loadedModel);
        disposeModel(loadedModel);
        loadedModel = null;
    }
}

function showDefaultShape() {
    clearModel();
    defaultMesh.visible = true;
    camera.position.z = DEFAULT_CAM_Z;
    zoomMin = 2; zoomMax = 30;
    setLoadStatus('');
}

function setModel(object, animations) {
    clearModel();
    defaultMesh.visible = false;

    // Give meshes without a usable material a standard one (common with raw OBJ)
    object.traverse((o) => {
        if (o.isMesh && !o.material) {
            o.material = new THREE.MeshStandardMaterial({ color: 0xcccccc, roughness: 0.5, metalness: 0.2 });
        }
    });
    forEachMaterial(object, (m) => { if (m.color) m.userData.origColor = m.color.clone(); });

    // Wrap so scaling/centering stay independent of player rotation
    // (and so animation tracks on the model's own nodes can't undo the auto-size)
    const wrapper = new THREE.Group();
    wrapper.add(object);
    player.add(wrapper);
    loadedModel = wrapper;
    player.rotation.set(0, 0, 0);
    player.quaternion.identity();

    // Skinned/animated meshes can move outside their rest-pose bounds, so never cull them
    object.traverse((o) => { if (o.isMesh) o.frustumCulled = false; });

    if (animations && animations.length) {
        animClips = animations;
        mixer = new THREE.AnimationMixer(object);
        animSelect.innerHTML = '';
        animations.forEach((clip, i) => {
            const opt = document.createElement('option');
            opt.value = i;
            opt.textContent = (clip.name || 'Animation ' + (i + 1)) + ' (' + clip.duration.toFixed(1) + 's)';
            animSelect.appendChild(opt);
        });
        animPlay.checked = true;
        mixer.timeScale = 1;
        animBox.style.display = '';
        playClip(0);          // plays the first clip and auto-sizes to it
    } else {
        fitModel(wrapper, object, null);
        fitCameraToRadius(MODEL_RADIUS * 1.35);
    }
    if (tintModel.checked) applyColor(colorPicker.value);
}

function loadFiles(fileList) {
    const files = Array.from(fileList);
    if (!files.length) return;

    const main = files.find((f) => ['glb', 'gltf'].includes(ext(f.name))) ||
                 files.find((f) => ext(f.name) === 'obj');
    if (!main) {
        setLoadStatus('No .obj, .gltf or .glb file found in selection.', true);
        return;
    }

    if (ext(main.name) === 'gltf') {
        findMissingGltfResources(main, files).then((missing) => {
            if (missing.length) {
                setLoadStatus('Missing files for ' + main.name + ': ' + missing.join(', ') +
                    '. Use "Upload Folder" or drop the whole folder, or use a .glb instead.', true);
                return;
            }
            startLoad(main, files);
        }).catch((err) => { console.error(err); setLoadStatus('Could not read ' + main.name, true); });
    } else {
        startLoad(main, files);
    }
}

// Lists external files a .gltf references that were not provided
async function findMissingGltfResources(main, files) {
    const json = JSON.parse(await main.text());
    const uris = [...(json.buffers || []), ...(json.images || [])]
        .map((r) => r.uri)
        .filter((u) => u && !u.startsWith('data:'));
    const have = new Set(files.map((f) => f.name));
    const missing = uris
        .map((u) => decodeURIComponent(u.split('?')[0].split('/').pop()))
        .filter((name) => !have.has(name));
    return [...new Set(missing)];
}

function startLoad(main, files) {
    // Map every provided file name to a blob URL so linked resources
    // (.bin, textures, .mtl) resolve without a server.
    const urlMap = {};
    files.forEach((f) => { urlMap[f.name] = URL.createObjectURL(f); });
    const revokeAll = () => Object.values(urlMap).forEach((u) => URL.revokeObjectURL(u));

    const manager = new THREE.LoadingManager();
    manager.setURLModifier((url) => {
        const name = decodeURIComponent(url.split('?')[0].split('/').pop());
        return urlMap[name] || url;
    });

    const fail = (err) => {
        console.error(err);
        setLoadStatus('Failed to load ' + main.name + ' (see console).', true);
        revokeAll();
    };
    const done = (object, anims) => {
        setModel(object, anims);
        setLoadStatus('Loaded: ' + main.name);
        // textures may still be loading; keep URLs alive until manager finishes
        manager.onLoad = revokeAll;
        setTimeout(revokeAll, 30000);
    };

    setLoadStatus('Loading ' + main.name + '...');
    const type = ext(main.name);

    if (type === 'glb' || type === 'gltf') {
        new THREE.GLTFLoader(manager).load(urlMap[main.name], (gltf) => done(gltf.scene, gltf.animations), undefined, fail);
    } else {
        const objLoader = new THREE.OBJLoader(manager);
        const mtl = files.find((f) => ext(f.name) === 'mtl');
        const loadObj = () => objLoader.load(urlMap[main.name], (obj) => done(obj, []), undefined, fail);
        if (mtl) {
            new THREE.MTLLoader(manager).load(urlMap[mtl.name], (mats) => {
                mats.preload();
                objLoader.setMaterials(mats);
                loadObj();
            }, undefined, fail);
        } else {
            // No .mtl: give OBJ a decent default material
            objLoader.setMaterials(undefined);
            const origLoad = objLoader.load.bind(objLoader);
            origLoad(urlMap[main.name], (obj) => {
                obj.traverse((o) => {
                    if (o.isMesh) o.material = new THREE.MeshStandardMaterial({ color: 0xcccccc, roughness: 0.4, metalness: 0.3 });
                });
                done(obj, []);
            }, undefined, fail);
        }
    }
}

// Upload button + file input
$('uploadBtn').addEventListener('click', () => $('fileInput').click());
$('fileInput').addEventListener('change', (e) => { loadFiles(e.target.files); e.target.value = ''; });
$('folderBtn').addEventListener('click', () => $('folderInput').click());
$('folderInput').addEventListener('change', (e) => { loadFiles(e.target.files); e.target.value = ''; });
$('resetModelBtn').addEventListener('click', showDefaultShape);

// Drag & drop
const overlay = $('dropOverlay');
let dragDepth = 0;
window.addEventListener('dragenter', (e) => { e.preventDefault(); dragDepth++; overlay.classList.add('active'); });
window.addEventListener('dragleave', (e) => { e.preventDefault(); if (--dragDepth <= 0) { dragDepth = 0; overlay.classList.remove('active'); } });
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', (e) => {
    e.preventDefault();
    dragDepth = 0;
    overlay.classList.remove('active');
    if (!e.dataTransfer) return;
    const items = Array.from(e.dataTransfer.items || []);
    const entries = items.map((i) => i.webkitGetAsEntry && i.webkitGetAsEntry()).filter(Boolean);
    if (entries.length) {
        // Walk dropped folders so nested files (e.g. textures/) are included
        Promise.all(entries.map(readEntry)).then((nested) => loadFiles(nested.flat()));
    } else if (e.dataTransfer.files.length) {
        loadFiles(e.dataTransfer.files);
    }
});

function readEntry(entry) {
    if (entry.isFile) return new Promise((res) => entry.file((f) => res([f]), () => res([])));
    const reader = entry.createReader();
    const all = [];
    const readBatch = () => new Promise((res) => reader.readEntries(res, () => res([])));
    return (async () => {
        let batch;
        while ((batch = await readBatch()).length) all.push(...batch);   // readEntries returns chunks
        return (await Promise.all(all.map(readEntry))).flat();
    })();
}

// Don't leave buttons/sliders focused (so Space/WASD keep working)
document.querySelectorAll('#ui button').forEach((b) => b.addEventListener('click', () => b.blur()));
document.querySelectorAll('#ui input[type="range"], #ui input[type="checkbox"]').forEach((el) =>
    el.addEventListener('change', () => el.blur()));

// --- RESET UI TO STARTUP STATE ---
// Browsers may restore old form values on reload; force everything back to defaults.
function resetUIToDefaults() {
    colorPicker.value = '#00ffcc';
    defaultMesh.material.color.set('#00ffcc');
    tintModel.checked = false;
    $('showLight').checked = true;
    lightMarker.visible = true;
    $('resetLightBtn').click();   // light position, power, ambient, light color
}
resetUIToDefaults();
window.addEventListener('load', resetUIToDefaults);
window.addEventListener('pageshow', resetUIToDefaults);

// --- MOUSE / KEYBOARD ---
window.addEventListener('keydown', (e) => {
    keys[e.code] = true;

    if (e.code === 'KeyR') {
        autoRotate = !autoRotate;
        uiStatus.innerText = `Auto-Rotate: ${autoRotate ? 'ON' : 'OFF'}`;
        uiStatus.style.color = autoRotate ? '#ff00ff' : '#00ffcc';
    }
    if (e.code === 'Space') {
        e.preventDefault();
        const randomColor = '#' + Math.floor(Math.random() * 16777215).toString(16).padStart(6, '0');
        colorPicker.value = randomColor;
        applyColor(randomColor);
    }
});
window.addEventListener('keyup', (e) => keys[e.code] = false);

window.addEventListener('mousedown', (e) => {
    if (e.target.closest('#ui')) return;
    isDragging = true;
    previousMousePosition = { x: e.clientX, y: e.clientY };
});
window.addEventListener('mouseup', () => { isDragging = false; });

window.addEventListener('mousemove', (e) => {
    const dx = e.clientX - previousMousePosition.x;
    const dy = e.clientY - previousMousePosition.y;

    if (isDragging) {
        if (e.shiftKey) {
            // Shift + drag: move the light in the screen plane
            mainLight.position.x += dx * 0.03;
            mainLight.position.y -= dy * 0.03;
            syncLightUI();
        } else if (!autoRotate) {
            const q = new THREE.Quaternion().setFromEuler(
                new THREE.Euler(toRadians(dy * 0.5), toRadians(dx * 0.5), 0, 'XYZ')
            );
            player.quaternion.premultiply(q);
        }
    }
    previousMousePosition = { x: e.clientX, y: e.clientY };
});

window.addEventListener('wheel', (e) => {
    if (e.target.closest('#ui')) return;
    camera.position.z = THREE.MathUtils.clamp(camera.position.z + e.deltaY * 0.01, zoomMin, zoomMax);
}, { passive: true });

// --- RENDER LOOP ---
function animate() {
    requestAnimationFrame(animate);
    if (mixer) mixer.update(clock.getDelta()); else clock.getDelta();

    if (autoRotate) {
        player.rotation.x += 0.01;
        player.rotation.y += 0.01;
    } else {
        if (keys['KeyW']) player.rotation.x -= rotateSpeed;
        if (keys['KeyS']) player.rotation.x += rotateSpeed;
        if (keys['KeyA']) player.rotation.y -= rotateSpeed;
        if (keys['KeyD']) player.rotation.y += rotateSpeed;
    }

    renderer.render(scene, camera);
}

// Shift the view so the model is centered in the space NOT covered by the menu
const uiPanel = $('ui');
function updateViewOffset() {
    const w = window.innerWidth, h = window.innerHeight;
    const covered = (w > 700) ? uiPanel.offsetWidth + 12 : 0;   // skip on narrow screens
    camera.setViewOffset(w, h, -covered / 2, 0, w, h);
}

$('collapseBtn').addEventListener('click', () => {
    const collapsed = uiPanel.classList.toggle('collapsed');
    $('collapseBtn').innerHTML = collapsed ? '+' : '&minus;';
    $('collapseBtn').blur();
    updateViewOffset();
});

window.addEventListener('resize', () => {
    camera.aspect = window.innerWidth / window.innerHeight;
    renderer.setSize(window.innerWidth, window.innerHeight);
    updateViewOffset();
});
updateViewOffset();

animate();