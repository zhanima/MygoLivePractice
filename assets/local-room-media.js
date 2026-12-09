"use strict";

(function(){
  const $ = id => document.getElementById(id);
  const T = s => (window.__T ? window.__T(s) : s);
  const copy = (ja, zh) => (window.__I18N?.lang === "ja" ? ja : zh);
  const btn = $("bgmBtn"), panel = $("bgmPanel"), picker = $("bgmPicker"),
        selectBtn = $("bgmSel"), selectedLabel = $("bgmSelectedLabel"), options = $("bgmOptions"),
        localFiles = $("bgmLocalFiles"), transport = $("bgmTransport"), primaryRow = $("bgmPrimaryRow"),
        dirBtn = $("bgmDirBtn"), fileBtn = $("bgmFileBtn"),
        dirIn = $("bgmDirIn"), fileIn = $("bgmFileIn"),
        goBtn = $("bgmGo"), listenBtn = $("bgmListen"), statEl = $("bgmStat"), ctrlEl = $("bgmCtrl"),
        nowEl = $("bgmNow"), seekEl = $("bgmSeek"), timeEl = $("bgmTime"),
        playBtn = $("bgmPlay"), re5Btn = $("bgmRe5"), stopBtn = $("bgmStop"),
        volEl = $("bgmVol"), volV = $("bgmVolV"), loopEl = $("bgmLoop"),
        cdWrap = $("bgmCd"), cdSong = $("bgmCdSong"), cdNum = $("bgmCdNum"),
        cdCancel = $("bgmCdCancel"), audio = $("bgmAudio");

  const SILENT_WAV = "data:audio/wav;base64,UklGRigAAABXQVZFZm10IBIAAAABAAEARKwAAIhYAQACABAAAABkYXRhAgAAAAEA";
  let tracks = [];
  let curTrack = null;
  let loadedKey = "";
  let blobUrl = "";
  let abortCtrl = null;
  let cdTimer = 0;
  let loadSeq = 0;
  let unlocked = false;
  let actx = null;
  let state = "idle"; // idle | loading | countdown | playing | paused | ended
  let loadPct = -1;
  let cdSec = 5;
  let seeking = false;
  let seekDirty = false;
  let shownTracks = [];
  let selectedKey = "";
  let activeOption = -1;
  let roomJoined = false;
  let soloSelection = "";
  let soloLoop = false;
  let entrySong = null;
  let roomSong = null;
  let roomSongKey = "";
  let pendingRoomSong = null;
  let playAttempt = null;
  let needsGesture = false;
  let roomLoadError = false;

  const roomState = () => window.RoomMedia?.state;
  const roomClock = () => window.RoomMedia?.now() ?? Date.now();
  const canControl = () => !roomJoined || (roomState()?.ready && roomState()?.host);

  function fmtTime(sec) {
    if (!Number.isFinite(sec) || sec < 0) sec = 0;
    const m = Math.floor(sec / 60), s = Math.floor(sec % 60);
    return m + ":" + (s < 10 ? "0" : "") + s;
  }

  function playTick(high) {
    try {
      if (!actx) actx = new (window.AudioContext || window.webkitAudioContext)();
      if (actx.state === "suspended") actx.resume();
      const osc = actx.createOscillator(), g = actx.createGain();
      osc.type = "sine";
      osc.frequency.value = high ? 1320 : 880;
      g.gain.setValueAtTime(high ? 0.14 : 0.09, actx.currentTime);
      g.gain.exponentialRampToValueAtTime(0.0001, actx.currentTime + (high ? 0.18 : 0.09));
      osc.connect(g); g.connect(actx.destination);
      osc.start(); osc.stop(actx.currentTime + (high ? 0.19 : 0.1));
    } catch {}
  }

  function unlockAudio(primeEl) {
    try {
      if (!actx) actx = new (window.AudioContext || window.webkitAudioContext)();
      if (actx.state === "suspended") actx.resume();
    } catch {}
    if (unlocked || !primeEl) return;
    unlocked = true;
    try {
      audio.muted = true;
      audio.src = SILENT_WAV;
      const p = audio.play();
      if (p && p.then) p.then(() => {
        if (audio.src === SILENT_WAV) audio.pause();
        audio.muted = false;
      }).catch(() => { audio.muted = false; });
      else audio.muted = false;
    } catch { audio.muted = false; }
  }

  function updStatusText() {
    statEl.hidden = state === "idle" && canControl() && shownTracks.length > 0;
    if (state === "idle") {
      if (roomJoined && !roomState()?.ready) {
        statEl.textContent = roomState()?.supported === false
          ? copy("このサーバーではルームの選曲を同期できません", "该服务器暂不支持房间音乐同步")
          : copy("ルームに接続中…", "正在连接房间…");
      } else if (roomJoined && !canControl()) {
        statEl.textContent = copy("ルームの曲はホストが選びます", "等待房主选歌");
      } else if (!shownTracks.length) {
        statEl.textContent = T("music フォルダに MP3 がありません。「📂 フォルダ選択」または「🎵 MP3選択」も使えます");
      }
      btn.textContent = "🎵 BGM";
      btn.classList.remove("playing");
    } else if (state === "loading") {
      statEl.textContent = T("読み込み中…") + (loadPct >= 0 ? " " + loadPct + "%" : "");
      btn.textContent = "🎵 " + (loadPct >= 0 ? loadPct + "%" : "…");
      btn.classList.remove("playing");
    } else if (state === "countdown") {
      statEl.textContent = T("読み込み完了！カウントダウン中：") + cdSec + "s";
      btn.textContent = "🎵 " + cdSec + "s";
      btn.classList.remove("playing");
    } else if (state === "playing") {
      statEl.textContent = T("再生中");
      btn.textContent = T("🎵 再生中");
      btn.classList.add("playing");
      playBtn.textContent = T("⏸ 一時停止");
    } else if (state === "paused") {
      statEl.textContent = T("一時停止中");
      btn.textContent = T("🎵 一時停止");
      btn.classList.remove("playing");
      playBtn.textContent = T("▶ 再開");
    } else if (state === "ended") {
      statEl.textContent = T("再生終了");
      btn.textContent = "🎵 BGM";
      btn.classList.remove("playing");
      playBtn.textContent = T("▶ もう一度再生");
    }
    if (curTrack && !cdWrap.hidden && cdWrap.classList.contains("show")) {
      cdSong.textContent = "🎵 " + curTrack.title;
    }
    if (roomLoadError) {
      statEl.hidden = false;
      statEl.textContent = copy("曲を読み込めませんでした", "歌曲加载失败");
    } else if (needsGesture) statEl.hidden = true;
    updateControls();
  }

  function updateControls() {
    const editable = canControl();
    selectBtn.disabled = !editable || !shownTracks.length;
    goBtn.hidden = !editable;
    goBtn.disabled = !selectedKey || (!roomJoined && state === "loading");
    localFiles.hidden = roomJoined;
    transport.hidden = !editable;
    seekEl.disabled = !editable;
    loopEl.disabled = !editable;
    nowEl.hidden = curTrack?.key === selectedKey;
    cdCancel.hidden = !editable || state !== "countdown";
    listenBtn.hidden = !(roomJoined && roomSong?.playing && (needsGesture || roomLoadError));
    listenBtn.textContent = roomLoadError ? copy("再試行", "重试") : copy("▶ 同期再生", "▶ 同步收听");
    primaryRow.hidden = goBtn.hidden && listenBtn.hidden;
    if (selectBtn.disabled && !options.hidden) closePicker();
  }

  function closePicker(restoreFocus = false) {
    options.hidden = true;
    selectBtn.setAttribute("aria-expanded", "false");
    if (restoreFocus) selectBtn.focus();
  }

  function highlightOption(index) {
    if (!shownTracks.length) return;
    options.children[activeOption]?.classList.remove("active");
    activeOption = Math.max(0, Math.min(index, shownTracks.length - 1));
    const option = options.children[activeOption];
    option.classList.add("active");
    options.setAttribute("aria-activedescendant", option.id);
    option.scrollIntoView({ block: "nearest" });
  }

  function openPicker() {
    if (selectBtn.disabled) return;
    options.hidden = false;
    selectBtn.setAttribute("aria-expanded", "true");
    options.focus({ preventScroll: true });
    highlightOption(Math.max(0, shownTracks.findIndex(tr => tr.key === selectedKey)));
  }

  function chooseOption(index) {
    if (!canControl() || !shownTracks[index]) return;
    const old = shownTracks.findIndex(tr => tr.key === selectedKey);
    options.children[old]?.setAttribute("aria-selected", "false");
    const track = shownTracks[index];
    selectedKey = track.key;
    selectedLabel.textContent = track.title;
    options.children[index].setAttribute("aria-selected", "true");
    updateControls();
    closePicker(true);
  }

  function rebuildSelect(keepKey = selectedKey) {
    shownTracks = roomJoined ? tracks.filter(track => track.shared) : tracks;
    selectedKey = shownTracks.some(tr => tr.key === keepKey) ? keepKey : "";
    if (!selectedKey && shownTracks.length === 1 && canControl()) selectedKey = shownTracks[0].key;
    selectedLabel.textContent = shownTracks.find(tr => tr.key === selectedKey)?.title || T("曲を選択");
    options.replaceChildren();
    activeOption = -1;
    const fragment = document.createDocumentFragment();
    shownTracks.forEach((tr, idx) => {
      const option = document.createElement("div");
      option.id = "bgmOption-" + idx;
      option.className = "bgmOption";
      option.dataset.index = idx;
      option.setAttribute("role", "option");
      option.setAttribute("aria-selected", String(tr.key === selectedKey));
      option.textContent = tr.title + (tr.bpm ? " (" + tr.bpm + " BPM)" : "");
      fragment.appendChild(option);
    });
    options.appendChild(fragment);
    if (!options.hidden) highlightOption(Math.max(0, shownTracks.findIndex(tr => tr.key === selectedKey)));
    updStatusText();
  }

  selectBtn.addEventListener("click", () => options.hidden ? openPicker() : closePicker());
  selectBtn.addEventListener("keydown", event => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    event.preventDefault();
    event.stopPropagation();
    openPicker();
  });
  let typeAhead = "", typeTime = 0;
  options.addEventListener("keydown", event => {
    event.stopPropagation();
    if (event.key === "Tab") return;
    const keys = { ArrowUp: activeOption - 1, ArrowDown: activeOption + 1, Home: 0, End: shownTracks.length - 1 };
    if (Object.hasOwn(keys, event.key)) highlightOption(keys[event.key]);
    else if (event.key === "Enter" || event.key === " ") chooseOption(activeOption);
    else if (event.key === "Escape") closePicker(true);
    else if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
      const now = performance.now();
      typeAhead = (now - typeTime < 700 ? typeAhead : "") + event.key.toLocaleLowerCase();
      typeTime = now;
      const match = shownTracks.findIndex(tr => tr.title.toLocaleLowerCase().startsWith(typeAhead));
      if (match >= 0) highlightOption(match);
    } else return;
    event.preventDefault();
  });
  options.addEventListener("keyup", event => event.stopPropagation());
  options.addEventListener("mousedown", event => event.preventDefault());
  options.addEventListener("click", event => {
    const option = event.target.closest(".bgmOption");
    if (option) chooseOption(Number(option.dataset.index));
  });
  picker.addEventListener("focusout", event => {
    if (!picker.contains(event.relatedTarget)) closePicker();
  });
  document.addEventListener("pointerdown", event => {
    if (!options.hidden && !picker.contains(event.target)) closePicker();
  });

  function addManifestTracks(list) {
    if (!Array.isArray(list)) return;
    list.forEach(item => {
      if (!item) return;
      const file = typeof item === "string" ? item : item.file;
      if (!file || !/\.mp3$/i.test(file)) return;
      const key = "dir:" + file;
      if (tracks.some(t => t.key === key)) return;
      const title = (typeof item === "object" && item.title) ? item.title : file.replace(/\.mp3$/i, "");
      const bpm = (typeof item === "object" && Number.isFinite(+item.bpm)) ? +item.bpm : null;
      tracks.push({ key, file, title, bpm, fileObj: null, shared: true });
    });
  }

  // 1. Load static manifest window.BGM_LIST (names only, zero audio bytes loaded!)
  addManifestTracks(window.BGM_LIST || []);
  rebuildSelect();

  // 2. If served over local HTTP server (e.g. python3 -m http.server), auto-discover ./music/*.mp3 filenames from directory index (HTML listing only, zero audio bytes!)
  if (/^https?:$/.test(location.protocol) && /^(localhost|127\.0\.0\.1|192\.168\.|10\.)/.test(location.hostname)) {
    fetch("./music/", { cache: "no-store" }).then(r => r.ok ? r.text() : "").then(html => {
      if (!html || !/<a\s/i.test(html)) return;
      const re = /href=["']([^"'?#]+\.mp3)["']/ig;
      let m, added = false;
      while ((m = re.exec(html))) {
        let fn = decodeURIComponent(m[1]).replace(/^.*\/+/, "");
        if (fn && !tracks.some(t => t.key === "dir:" + fn)) {
          const bm = fn.match(/(\d{2,3})\s*bpm/i);
          tracks.push({ key: "dir:" + fn, file: fn, title: fn.replace(/\.mp3$/i, ""), bpm: bm ? +bm[1] : null, fileObj: null });
          added = true;
        }
      }
      if (added) rebuildSelect();
    }).catch(() => {});
  }

  // 3. Local folder / MP3 file picker (stores File references only; zero bytes read until user clicks Load!)
  function onLocalFiles(fileList) {
    if (roomJoined || !fileList || !fileList.length) return;
    const mp3s = [...fileList].filter(f => /\.mp3$/i.test(f.name) || f.type === "audio/mpeg")
      .sort((a, b) => a.name.localeCompare(b.name));
    if (!mp3s.length) return;
    let firstNew = "";
    mp3s.forEach(f => {
      const key = "local:" + f.name + ":" + f.size;
      if (!firstNew) firstNew = key;
      if (!tracks.some(t => t.key === key)) {
        const bm = f.name.match(/(\d{2,3})\s*bpm/i);
        tracks.push({ key, file: f.name, title: f.name.replace(/\.mp3$/i, ""), bpm: bm ? +bm[1] : null, fileObj: f });
      }
    });
    rebuildSelect(firstNew);
  }
  dirBtn.addEventListener("click", () => dirIn.click());
  fileBtn.addEventListener("click", () => fileIn.click());
  dirIn.addEventListener("change", e => { onLocalFiles(e.target.files); dirIn.value = ""; });
  fileIn.addEventListener("change", e => { onLocalFiles(e.target.files); fileIn.value = ""; });

  function clearCountdown() {
    if (cdTimer) { clearInterval(cdTimer); clearTimeout(cdTimer); cdTimer = 0; }
    cdWrap.classList.remove("show");
  }

  function stopAll(resetLoaded) {
    loadSeq++;
    if (abortCtrl) { try { abortCtrl.abort(); } catch {} abortCtrl = null; }
    clearCountdown();
    try { audio.pause(); } catch {}
    try { if (audio.readyState > 0) audio.currentTime = 0; } catch {}
    if (resetLoaded) {
      // Never call removeAttribute("src") + audio.load() here: per HTML5 spec that queues an async error event that races with the next load!
      loadedKey = "";
      ctrlEl.hidden = true;
      state = "idle";
    } else if (loadedKey) {
      state = "paused";
      playBtn.textContent = T("▶ 再開");
    } else {
      state = "idle";
    }
    updStatusText();
  }

  function drawCountdown(text, high) {
    cdNum.textContent = text;
    cdNum.classList.remove("pop");
    void cdNum.offsetWidth;
    cdNum.classList.add("pop");
    playTick(high);
  }

  function applyBeat() {
    if (curTrack?.bpm) {
      const bpmEl = $("bpm");
      if (bpmEl) {
        bpmEl.value = Math.max(80, Math.min(220, Math.round(curTrack.bpm)));
        bpmEl.dispatchEvent(new Event("input"));
      }
    }
    window.__resetBeat?.();
  }

  function setRoomSong(track, position, playing, delay = 0) {
    if (!roomJoined || !canControl() || !track?.shared) return;
    sendRoomSong({
      file: track.file, position, playing, loop: loopEl.checked, delay
    });
  }

  function sendRoomSong(song) {
    if (window.RoomMedia.set("song", song)) {
      pendingRoomSong = { ...song, at: roomClock() + (song.delay || 0), expires: performance.now() + 3000 };
    }
  }

  function songPending() {
    return pendingRoomSong && performance.now() < pendingRoomSong.expires ? pendingRoomSong : null;
  }

  function syncRoomPlayback(forceSeek = false) {
    const song = roomSong;
    if (!song || roomLoadError || roomClock() < song.at) return;
    const elapsed = song.playing ? Math.max(0, (roomClock() - song.at) / 1000) : 0;
    let position = song.position + elapsed;
    const duration = audio.duration;
    const ended = song.playing && !song.loop && Number.isFinite(duration) && position >= duration;
    if (Number.isFinite(duration) && duration > 0) {
      position = song.loop ? position % duration : Math.min(position, duration);
    }
    if (audio.readyState > 0 && !seeking && (forceSeek || Math.abs(audio.currentTime - position) > 0.6)) {
      audio.currentTime = position;
    }
    if (!song.playing || ended) {
      audio.pause();
      state = ended ? "ended" : "paused";
    } else if (audio.paused && !needsGesture && !playAttempt) {
      const attempt = playAttempt = audio.play();
      attempt.then(() => {
        if (playAttempt !== attempt) return;
        playAttempt = null;
        needsGesture = false;
        syncRoomPlayback(true);
      }, error => {
        if (playAttempt !== attempt) return;
        playAttempt = null;
        needsGesture = error.name === "NotAllowedError";
        roomLoadError = !needsGesture;
        state = "paused";
        updStatusText();
      });
      return;
    } else if (!audio.paused) {
      state = "playing";
    }
    updStatusText();
  }

  function startRoomSchedule(song) {
    let lastShown = 0;
    const countdown = () => {
      if (roomSong !== song) return;
      const remaining = Math.ceil((song.at - roomClock()) / 1000);
      if (remaining < 1) {
        const showStart = cdWrap.classList.contains("show");
        clearCountdown();
        if (showStart) {
          cdWrap.classList.add("show");
          drawCountdown("START!", true);
          cdTimer = setTimeout(clearCountdown, 480);
          applyBeat();
        }
        syncRoomPlayback(true);
      } else if (remaining !== lastShown) {
        lastShown = remaining;
        cdSec = remaining;
        cdSong.textContent = "🎵 " + curTrack.title;
        drawCountdown(String(remaining), false);
        updStatusText();
      }
    };
    if (song.playing && song.at > roomClock()) {
      state = "countdown";
      panel.classList.remove("open");
      closePicker();
      btn.setAttribute("aria-expanded", "false");
      cdWrap.classList.add("show");
      cdTimer = setInterval(countdown, 50);
      countdown();
    } else {
      syncRoomPlayback(true);
    }
  }

  function followRoomSong(song, reload = false) {
    const track = tracks.find(item => item.shared && item.file === song?.file);
    clearCountdown();
    playAttempt = null;
    needsGesture = false;
    roomLoadError = false;
    seeking = seekDirty = false;
    if (!track) {
      if (!canControl()) rebuildSelect("");
      stopAll(true);
      return;
    }
    if (loadedKey !== track.key || reload) {
      audio.pause();
      if (loadedKey !== track.key) rebuildSelect(track.key);
      loadedKey = track.key;
      state = "loading";
      loadPct = -1;
      audio.src = "./music/" + encodeURIComponent(track.file);
      audio.load();
    } else if (!song.playing || song.at > roomClock()) {
      audio.pause();
    }
    curTrack = track;
    loopEl.checked = audio.loop = song.loop;
    nowEl.textContent = "🎵 " + track.title;
    ctrlEl.hidden = false;
    updStatusText();
    startRoomSchedule(song);
  }

  function onRoomMediaChange() {
    const room = roomState();
    const joined = !!room?.joined;
    if (joined !== roomJoined) {
      if (joined) {
        soloSelection = selectedKey;
        soloLoop = loopEl.checked;
        if (curTrack?.shared && !audio.paused && !audio.ended) {
          entrySong = { file: curTrack.file, position: audio.currentTime, playing: true, loop: audio.loop };
        }
      } else {
        entrySong = null;
      }
      roomJoined = joined;
      roomSong = null;
      roomSongKey = "";
      pendingRoomSong = null;
      playAttempt = null;
      needsGesture = false;
      roomLoadError = false;
      stopAll(true);
      if (blobUrl) { URL.revokeObjectURL(blobUrl); blobUrl = ""; }
      audio.preload = joined ? "auto" : "none";
      loopEl.checked = audio.loop = joined ? false : soloLoop;
      closePicker();
      rebuildSelect(joined ? "" : soloSelection);
    }
    if (!room?.host || !room?.ready) pendingRoomSong = null;
    if (!roomJoined || !room?.ready) { updStatusText(); return; }
    if (entrySong) {
      const song = entrySong;
      entrySong = null;
      if (room.host && !room.song && room.revision === 0) sendRoomSong(song);
    }
    if (pendingRoomSong && room.song && ["file", "position", "playing", "loop"].every(key =>
      pendingRoomSong[key] === room.song[key])) pendingRoomSong = null;
    const nextKey = room.song ? JSON.stringify(room.song) : "";
    if (nextKey === roomSongKey) { updStatusText(); return; }
    roomSong = room.song;
    roomSongKey = nextKey;
    followRoomSong(roomSong);
  }

  function startFiveSecCountdown(seq) {
    if (seq !== loadSeq || !curTrack) return;
    clearCountdown();
    try { audio.pause(); audio.currentTime = 0; } catch {}
    state = "countdown";
    cdSec = 5;
    // Close BGM sheet so user has full view of the 3D stage to prepare
    panel.classList.remove("open");
    btn.setAttribute("aria-expanded", "false");
    cdSong.textContent = "🎵 " + curTrack.title;
    cdCancel.hidden = false;
    cdWrap.classList.add("show");

    drawCountdown("5", false);
    updStatusText();

    const tStart = performance.now();
    let lastShown = 5;
    cdTimer = setInterval(() => {
      if (seq !== loadSeq) { clearCountdown(); return; }
      const elapsed = (performance.now() - tStart) / 1000;
      const rem = Math.ceil(5 - elapsed);
      if (rem >= 1 && rem < lastShown) {
        lastShown = rem;
        cdSec = rem;
        drawCountdown(String(rem), false);
        updStatusText();
      } else if (elapsed >= 5) {
        clearInterval(cdTimer);
        cdTimer = 0;
        cdCancel.hidden = true;
        drawCountdown("START!", true);
        // Sync stage BPM (if specified) & beat phase right at song start!
        applyBeat();
        audio.volume = Number(volEl.value) / 100;
        audio.loop = loopEl.checked;
        audio.currentTime = 0;
        const p = audio.play();
        state = "playing";
        ctrlEl.hidden = false;
        nowEl.textContent = "🎵 " + curTrack.title;
        updStatusText();
        if (p && p.catch) {
          p.catch(() => {
            state = "paused";
            panel.classList.add("open");
            btn.setAttribute("aria-expanded", "true");
            updStatusText();
          });
        }
        cdTimer = setTimeout(() => { cdWrap.classList.remove("show"); }, 480);
      }
    }, 50);
  }

  function assignAndWaitReady(seq, newSrc, oldBlobToRevoke) {
    return new Promise((resolve, reject) => {
      if (seq !== loadSeq) return reject(new Error("aborted"));
      let done = false;
      const cleanup = () => {
        audio.removeEventListener("canplaythrough", onOk);
        audio.removeEventListener("canplay", onOk);
        audio.removeEventListener("loadeddata", onLoaded);
        audio.removeEventListener("error", onErr);
      };
      const finish = () => {
        if (done) return;
        done = true;
        cleanup();
        if (oldBlobToRevoke) { try { URL.revokeObjectURL(oldBlobToRevoke); } catch {} }
        resolve();
      };
      const onOk = () => finish();
      const onLoaded = () => { if (audio.readyState >= 2) finish(); };
      const onErr = () => {
        if (done) return;
        // Ignore stale error events that do not belong to newSrc
        if (audio.src && audio.src.startsWith("data:")) return;
        done = true;
        cleanup();
        reject(new Error("audio_error"));
      };
      audio.src = newSrc;
      if (audio.readyState >= 3) { finish(); return; }
      audio.addEventListener("canplaythrough", onOk);
      audio.addEventListener("canplay", onOk);
      audio.addEventListener("loadeddata", onLoaded);
      audio.addEventListener("error", onErr);
      audio.load();
    });
  }

  async function loadSelectedAndCountdown() {
    const tr = shownTracks.find(t => t.key === selectedKey);
    if (!tr || !canControl()) return;
    if (roomJoined) {
      unlockAudio(!loadedKey);
      setRoomSong(tr, 0, true, 5000);
      return;
    }

    const isAsyncFetch = !tr.fileObj && /^https?:$/.test(location.protocol);
    unlockAudio(isAsyncFetch);

    // If this exact track is ALREADY loaded in memory, go straight to the 5-second countdown without re-downloading!
    if (loadedKey === tr.key && audio.src && !audio.src.startsWith("data:")) {
      curTrack = tr;
      startFiveSecCountdown(++loadSeq);
      return;
    }

    const prevBlob = blobUrl;
    blobUrl = "";
    stopAll(true);
    const seq = ++loadSeq;
    curTrack = tr;
    state = "loading";
    loadPct = -1;
    goBtn.disabled = true;
    updStatusText();

    try {
      if (tr.fileObj) {
        // Local File picked by user: ONLY this 1 selected File is turned into an ObjectURL and decoded!
        blobUrl = URL.createObjectURL(tr.fileObj);
        await assignAndWaitReady(seq, blobUrl, prevBlob);
        unlocked = true;
      } else if (isAsyncFetch) {
        // HTTP / GitHub Pages: stream ONLY this 1 selected MP3 completely into memory Blob before starting 5s countdown!
        abortCtrl = new AbortController();
        const url = "./music/" + encodeURIComponent(tr.file);
        const resp = await fetch(url, { signal: abortCtrl.signal });
        if (!resp.ok) throw new Error("http_" + resp.status);
        const total = +(resp.headers.get("content-length") || 0);
        if (resp.body && resp.body.getReader) {
          const reader = resp.body.getReader();
          const chunks = [];
          let rec = 0;
          loadPct = 0;
          updStatusText();
          while (true) {
            const { done, value } = await reader.read();
            if (seq !== loadSeq) { try { reader.cancel(); } catch {} return; }
            if (done) break;
            chunks.push(value);
            rec += value.byteLength;
            if (total > 0) {
              loadPct = Math.min(99, Math.round(rec / total * 100));
              updStatusText();
            }
          }
          const blob = new Blob(chunks, { type: "audio/mpeg" });
          blobUrl = URL.createObjectURL(blob);
        } else {
          const blob = await resp.blob();
          if (seq !== loadSeq) return;
          blobUrl = URL.createObjectURL(blob);
        }
        abortCtrl = null;
        loadPct = 100;
        updStatusText();
        await assignAndWaitReady(seq, blobUrl, prevBlob);
      } else {
        // file:// direct open: prime & load ONLY the 1 selected MP3 directly without SILENT_WAV swap
        const localUrl = "./music/" + encodeURIComponent(tr.file);
        await assignAndWaitReady(seq, localUrl, prevBlob);
        if (!unlocked) {
          unlocked = true;
          try {
            audio.muted = true;
            const p = audio.play();
            if (p && p.then) p.then(() => { if (state !== "playing") { audio.pause(); audio.currentTime = 0; } audio.muted = false; }).catch(() => { audio.muted = false; });
            else audio.muted = false;
          } catch { audio.muted = false; }
        }
      }

      if (seq !== loadSeq) return;
      loadedKey = tr.key;
      goBtn.disabled = false;
      ctrlEl.hidden = false;
      nowEl.textContent = "🎵 " + tr.title;
      startFiveSecCountdown(seq);
    } catch (err) {
      if (seq !== loadSeq) return;
      goBtn.disabled = !selectedKey;
      stopAll(true);
      statEl.textContent = T("読み込みに失敗しました。music フォルダ内に MP3 があるか確認してください");
    }
  }

  goBtn.addEventListener("click", loadSelectedAndCountdown);
  const retryRoomAudio = () => {
    if (!roomJoined || !roomSong?.playing) return;
    unlockAudio();
    if (roomLoadError) followRoomSong(roomSong, true);
    else {
      needsGesture = false;
      syncRoomPlayback(true);
    }
  };
  listenBtn.addEventListener("click", retryRoomAudio);
  audio.volume = Number(volEl.value) / 100;
  re5Btn.addEventListener("click", () => {
    if (!canControl() || !loadedKey || !curTrack) return;
    unlockAudio();
    if (roomJoined) {
      setRoomSong(curTrack, 0, true, 5000);
      return;
    }
    startFiveSecCountdown(++loadSeq);
  });
  cdCancel.addEventListener("click", () => {
    if (!canControl()) return;
    if (roomJoined) {
      if (roomSong) setRoomSong(curTrack, roomSong.position, false);
      panel.classList.add("open");
      btn.setAttribute("aria-expanded", "true");
      return;
    }
    clearCountdown();
    if (loadedKey) {
      state = "paused";
      ctrlEl.hidden = false;
      panel.classList.add("open");
      btn.setAttribute("aria-expanded", "true");
    } else {
      state = "idle";
    }
    updStatusText();
  });

  playBtn.addEventListener("click", () => {
    if (!canControl() || !loadedKey) return;
    unlockAudio();
    if (roomJoined) {
      const pending = songPending();
      const song = pending || roomSong;
      const ended = !pending && state === "ended";
      if (!pending && song?.playing && (needsGesture || roomLoadError)) retryRoomAudio();
      else if (song?.file === curTrack?.file) {
        setRoomSong(curTrack, ended ? 0 : (pending?.position ?? audio.currentTime), ended || !song.playing);
      }
      return;
    }
    if (audio.paused) {
      if (audio.ended) audio.currentTime = 0;
      audio.play().then(() => { state = "playing"; updStatusText(); }).catch(() => {});
    } else {
      audio.pause();
      state = "paused";
      updStatusText();
    }
  });

  stopBtn.addEventListener("click", () => {
    if (!canControl() || !loadedKey) return;
    if (roomJoined) {
      setRoomSong(curTrack, 0, false);
      return;
    }
    clearCountdown();
    audio.pause();
    audio.currentTime = 0;
    seekEl.value = 0;
    timeEl.textContent = "0:00 / " + fmtTime(audio.duration);
    state = "paused";
    updStatusText();
  });

  audio.addEventListener("timeupdate", () => {
    if (seeking) return;
    const dur = audio.duration || 0, cur = audio.currentTime || 0;
    if (dur > 0) seekEl.value = Math.round(cur / dur * 1000);
    timeEl.textContent = fmtTime(cur) + " / " + fmtTime(dur);
  });
  audio.addEventListener("loadedmetadata", () => {
    if (roomJoined && roomSong) syncRoomPlayback(true);
    timeEl.textContent = fmtTime(audio.currentTime || 0) + " / " + fmtTime(audio.duration || 0);
  });
  audio.addEventListener("error", () => {
    if (!roomJoined || !roomSong || !audio.error || audio.src.startsWith("data:")) return;
    roomLoadError = true;
    updStatusText();
  });
  audio.addEventListener("ended", () => {
    if (!audio.loop) { state = "ended"; updStatusText(); }
  });

  seekEl.addEventListener("pointerdown", () => { seeking = canControl(); });
  seekEl.addEventListener("input", () => {
    if (!canControl()) return;
    seeking = seekDirty = true;
    const dur = audio.duration || 0;
    if (dur > 0) timeEl.textContent = fmtTime(seekEl.value / 1000 * dur) + " / " + fmtTime(dur);
  });
  const endSeek = () => {
    if (!seekDirty || !canControl()) return;
    seeking = seekDirty = false;
    const dur = audio.duration || 0;
    if (!(dur > 0)) return;
    const position = seekEl.value / 1000 * dur;
    if (roomJoined) {
      const song = songPending() || roomSong;
      if (song?.file === curTrack?.file) {
        setRoomSong(curTrack, position, song.playing, Math.max(0, Math.round(song.at - roomClock())));
      }
    } else audio.currentTime = position;
  };
  seekEl.addEventListener("change", endSeek);
  seekEl.addEventListener("pointerup", () => { seeking = false; });
  seekEl.addEventListener("pointercancel", () => { seeking = seekDirty = false; });
  seekEl.addEventListener("blur", () => { seeking = false; });

  volEl.addEventListener("input", () => {
    const v = +volEl.value;
    audio.volume = v / 100;
    volV.textContent = v + "%";
  });
  loopEl.addEventListener("change", () => {
    if (!canControl()) return;
    if (roomJoined) {
      const pending = songPending();
      const song = pending || roomSong;
      if (song?.file === curTrack?.file) {
        setRoomSong(curTrack, pending?.position ?? audio.currentTime, song.playing, Math.max(0, Math.round(song.at - roomClock())));
      }
    } else audio.loop = loopEl.checked;
  });

  // Toggle BGM sheet mutually exclusively with Settings & Room panels
  btn.addEventListener("click", () => {
    const open = panel.classList.toggle("open");
    if (!open) closePicker();
    btn.setAttribute("aria-expanded", open);
    if (open) {
      $("panel").classList.remove("open");
      $("setBtn").setAttribute("aria-expanded", "false");
      $("roomPanel").classList.remove("open");
    }
  });
  $("setBtn").addEventListener("click", () => {
    panel.classList.remove("open");
    btn.setAttribute("aria-expanded", "false");
    closePicker();
  });
  $("hudBtn").addEventListener("click", () => {
    panel.classList.remove("open");
    btn.setAttribute("aria-expanded", "false");
    closePicker();
  });

  window.addEventListener("langchange", () => {
    rebuildSelect();
  });
  window.addEventListener("roommediachange", onRoomMediaChange);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && roomJoined && roomSong) syncRoomPlayback();
  });
  setInterval(() => {
    if (roomJoined && roomSong?.playing) syncRoomPlayback();
  }, 2000);
  onRoomMediaChange();
})();


(function(){
  const $ = id => document.getElementById(id);
  const T = s => (window.__T ? window.__T(s) : s);
  const vidBtn = $("vidBtn"), panel = $("vidPanel"),
        inp = $("biliIn"), hideChk = $("hideBand"), lightChk = $("hideLights"), stageChk = $("hideStage"), dmChk = $("biliDm"),
        sizeEl = $("biliSize"), sizeV = $("biliSizeV"), yEl = $("biliY"), yV = $("biliYV"),
        loadBtn = $("biliLoad"), capBtn = $("capBtn"), capAudioChk = $("capAudio"), capCoverChk = $("capCover"),
        capVolRow = $("capVolRow"), capVolEl = $("capVol"), capVolV = $("capVolV"),
        syncBox = $("vidSyncBox"), syncTimeIn = $("syncTimeIn"), timeRow = $("biliTimeRow"), loadRow = $("biliLoadRow"),
        syncCdOnlyBtn = $("syncCdOnlyBtn"), syncCatchRow = $("syncCatchRow"),
        syncCatchBtn = $("syncCatchBtn"), captureControls = $("biliCaptureControls"),
        localPlayRow = $("biliLocalPlayRow"), localPlayBtn = $("biliLocalPlay"), hideControlsBtn = $("biliHideControls"),
        external = $("biliExternal"), vidTip = $("vidTip"), liveStatus = $("biliLiveStatus"),
        vidCdEl = $("vidCd"), vidCdInfo = $("vidCdInfo"), vidCdNum = $("vidCdNum"),
        actRow = $("biliActRow"), closeBtn = $("biliClose"),
        stageEl = $("biliStage"), camEl = $("biliCam"), scrEl = $("biliScreen");

  const STORE_KEY = "masai.bili.v1";
  let active = false;
  let mode = ""; // "bili" | "capture"
  const room = window.RoomMedia;
  const liveOrigin = "https://www.bilibili.com";
  const words = (zh,ja) => document.documentElement.lang==="ja" ? ja : zh;
  const liveRoomId = value => /^[1-9]\d{0,11}$/.test(value || "");
  // Bilibili redirects these Singapore Major rooms to two aliases of the same page.
  const eventLiveRooms = {"34":"21622808", "35":"21622811"};
  let liveLookup = null;
  let currentMedia = null;
  let currentFrame = null;
  let openingPlayer = false;
  let endLocalVideoControl = null;
  let liveNotice = "";
  let roomVideoKey = null;
  let wasInRoom = false;
  let soloDraft = "";
  let soloVideo = null;
  let capStream = null;
  let capVid = null;

  // Restore last BV & capture prefs
  try {
    const saved = JSON.parse(localStorage.getItem(STORE_KEY) || "null");
    if (saved && typeof saved === "object") {
      if (saved.raw) inp.value = saved.raw;
      if (typeof saved.hide === "boolean") hideChk.checked = saved.hide;
      if (typeof saved.hideL === "boolean") lightChk.checked = saved.hideL;
      if (typeof saved.hideS === "boolean") stageChk.checked = saved.hideS;
      if (typeof saved.dm === "boolean") dmChk.checked = saved.dm;
      if (typeof saved.capAudio === "boolean") capAudioChk.checked = saved.capAudio;
      if (typeof saved.capCover === "boolean") capCoverChk.checked = saved.capCover;
      if (Number.isFinite(+saved.capVol)) capVolEl.value = Math.max(0, Math.min(100, +saved.capVol));
      if (Number.isFinite(+saved.size)) sizeEl.value = Math.max(70, Math.min(180, +saved.size));
      if (Number.isFinite(+saved.yOff)) yEl.value = Math.max(-300, Math.min(300, +saved.yOff));
    }
  } catch {}
  capVolV.textContent = capVolEl.value + "%";

  function savePrefs() {
    try {
      localStorage.setItem(STORE_KEY, JSON.stringify({
        raw: (room.state.joined && !room.state.host ? soloDraft : inp.value).trim(),
        hide: hideChk.checked,
        hideL: lightChk.checked,
        hideS: stageChk.checked,
        dm: dmChk.checked,
        capAudio: capAudioChk.checked,
        capCover: capCoverChk.checked,
        capVol: +capVolEl.value,
        size: +sizeEl.value,
        yOff: +yEl.value
      }));
    } catch {}
  }

  function parseBili(raw) {
    const s = (raw || "").trim();
    const bv = value => /^BV[0-9A-Za-z]{10}$/i.test(value||"") ? "BV"+value.slice(2) : null;
    const standalone = s.match(/^(BV[0-9A-Za-z]{10})(?:\?.*)?$/i);
    let url;
    try { url = new URL(standalone ? "https://www.bilibili.com/video/"+s : /^https?:\/\//i.test(s) ? s : "https://"+s); }
    catch { return null; }
    if (!/^https?:$/.test(url.protocol)||url.username||url.password||url.port) return null;
    if (url.hostname === "live.bilibili.com") {
      const id = url.pathname.match(/^\/(?:blanc\/)?([1-9]\d{0,11})\/?$/)?.[1];
      return id ? {type:"live",publicId:id} : null;
    }
    if (url.hostname === "www.bilibili.com" && url.pathname === "/blackboard/live/live-activity-player.html") {
      const id=url.searchParams.get("cid");
      return liveRoomId(id) ? {type:"live",publicId:id} : null;
    }
    let id=null;
    if (["www.bilibili.com","bilibili.com","m.bilibili.com"].includes(url.hostname)) {
      id=bv(url.pathname.match(/^\/video\/([^/]+)\/?$/)?.[1]);
    } else if (url.hostname==="player.bilibili.com" && url.pathname==="/player.html") {
      id=bv(url.searchParams.get("bvid"));
    }
    if (!id) return null;
    const p=Math.max(1,Math.min(9999,parseInt(url.searchParams.get("p")||url.searchParams.get("page"),10)||1));
    return {type:"vod",bv:id,p,sec:parseSec(url.searchParams.get("t")),dm:dmChk.checked};
  }

  async function resolveLiveRoom(publicId, controller) {
    if (location.protocol !== "file:") {
      const timeout = setTimeout(() => controller.abort(), 5000);
      try {
        const response = await fetch("/bilibili/live/" + publicId, {signal:controller.signal});
        if (response.ok) {
          const {room_id} = await response.json();
          if (typeof room_id === "string" && liveRoomId(room_id)) return room_id;
        }
      } catch {} finally { clearTimeout(timeout); }
    }
    return eventLiveRooms[publicId] ?? publicId;
  }

  function cancelLiveLookup() {
    liveLookup?.controller.abort();
    liveLookup = null;
  }

  function sourceUrl(media) {
    if (media.type==="live") return "https://live.bilibili.com/"+media.room_id;
    return "https://www.bilibili.com/video/"+media.bv+(media.p>1?"?p="+media.p:"");
  }

  function updUI() {
    const state=room.state;
    const canSet=!state.joined||state.host;
    const live=(canSet ? parseBili(inp.value) : state.video)?.type==="live";
    vidBtn.textContent = openingPlayer ? words("📺 正在打开视频", "📺 動画を開いています") :
      active ? (mode === "capture" ? T("🖥️ 共有中") : T("📺 再生中")) : T("📺 背景動画");
    vidBtn.classList.toggle("playing", active);
    inp.placeholder=words("BV 号、B 站视频或直播链接","BV番号・動画・ライブのURL");
    inp.disabled=!canSet;
    dmChk.disabled=!canSet;
    dmChk.closest(".row").hidden=live;
    timeRow.hidden=!state.joined||!canSet||live;
    $("syncTimeLbl").textContent=words("播放起点","開始位置");
    loadRow.hidden=!canSet;
    loadBtn.disabled=!canSet||liveLookup!==null;
    loadBtn.textContent=liveLookup ? words("正在解析直播…","ライブを確認中…") :
      state.joined ? words("▶ 房间播放","▶ ルームで再生") : T("▶ 背景スクリーンに読み込む");
    actRow.hidden=!canSet||(!active&&!state.video);
    closeBtn.disabled=!canSet;
    captureControls.hidden=state.joined;
    syncBox.hidden=!state.joined||!state.host;
    syncCdOnlyBtn.textContent=words("全员倒数 3 秒","全員3秒カウントダウン");
    syncCatchRow.hidden=!currentMedia||(!state.joined&&currentMedia.type!=="live");
    syncCatchBtn.textContent=currentMedia?.type==="live" ?
      (liveNotice==="muted"||liveNotice==="blocked" ? words("启用本机声音","この端末で音声を有効にする") : words("重新连接直播","ライブに再接続")) :
      words("同步当前进度","現在位置に同期");
    localPlayRow.hidden=!state.joined||currentMedia?.type!=="vod";
    localPlayBtn.textContent=words("本机播放或开声","この端末で再生・音声を有効にする");
    hideControlsBtn.hidden=!matchMedia("(any-hover: hover)").matches;
    hideControlsBtn.textContent=words("收起播放器控件","操作パネルを隠す");
    external.hidden=!currentMedia;
    if(currentMedia)external.href=sourceUrl(currentMedia);
    external.textContent=words("在 B 站打开","Bilibiliで開く");
    if(currentFrame?.dataset.roomVideo&&currentMedia?.type==="live"){
      // The official autoplay overlay may need a local tap. The live controls stay hidden.
      currentFrame.style.pointerEvents=liveNotice==="muted"||liveNotice==="blocked"?"auto":"none";
    }
    liveStatus.hidden=liveNotice!=="offline";
    liveStatus.textContent=words("直播间暂未开播","ライブは配信されていません");
    vidTip.hidden=state.joined&&state.host;
    vidTip.textContent=state.joined ? (state.supported?words("房主控制房间播放","再生はホストが操作します"):
      words("房间媒体需要新版服务器","ルーム再生には新しいサーバーが必要です")) :
      T("Bilibili のプレーヤーは画面内で操作できます。タブ共有では元の動画をウェブ全画面にできます。");
    capBtn.textContent = (active && mode === "capture")
      ? T("🔄 キャプチャ画面を切り替え")
      : T("🖥️ タブ・ウィンドウをキャプチャ");
  }

  // Exact Three.js CSS3DRenderer matrix math matching WebGL PerspectiveCamera G & screen at (0, 3.8, -7.55) size 9.6m x 5.4m
  const eps = v => Math.abs(v) < 1e-10 ? 0 : v;
  // Object matrix: scale 0.01 (960px -> 9.6m, 540px -> 5.4m) with negated Y axis for CSS +Y-down -> Three +Y-up, translated to (0, 3.8, -7.55)
  function applySize() {
    const sc = (+sizeEl.value || 130) / 100;
    const yOff = (+yEl.value || 0) / 100;
    const cy = 1.06 + 2.7 * sc + yOff;
    sizeV.textContent = Math.round(sc * 100) + "%";
    yV.textContent = (yOff > 0 ? "+" : "") + yOff.toFixed(2) + "m";
    scrEl.style.transform = "translate(-50%,-50%) matrix3d(" + sc + ",0,0,0,0," + (-sc) + ",0,0,0,0,1,0,0," + (cy * 100).toFixed(2) + ",-755,1)";
    if (active && window.__setBili3D) window.__setBili3D(true, hideChk.checked, sc, yOff, lightChk.checked, stageChk.checked);
  }
  applySize();
  let lastFov = "";
  let lastCam = "";

  window.__syncBili = function(G, W, H) {
    if (!active) return;
    // Check if camera is in front of the screen and facing roughly toward it (hide if behind or facing audience)
    const e = G.matrixWorldInverse.elements;
    // Screen center (0, 3.8, -7.55) in camera space Z:
    const _cy = 1.06 + 2.7 * ((+sizeEl.value || 130) / 100) + ((+yEl.value || 0) / 100);
    const camZ = e[6] * _cy + e[10] * (-7.55) + e[14];
    const camInFront = G.position.z > -7.45 && camZ < -0.5;
    if (!camInFront) {
      if (stageEl.style.visibility !== "hidden") stageEl.style.visibility = "hidden";
      return;
    }
    if (stageEl.style.visibility !== "visible") stageEl.style.visibility = "visible";

    const fovPx = 0.5 * G.projectionMatrix.elements[5] * H;
    const fovStr = fovPx.toFixed(2) + "px";
    if (fovStr !== lastFov) {
      lastFov = fovStr;
      stageEl.style.perspective = fovStr;
    }
    const camCss = "translateZ(" + fovPx.toFixed(2) + "px) matrix3d(" +
      eps(e[0]) + "," + eps(-e[1]) + "," + eps(e[2]) + "," + eps(e[3]) + "," +
      eps(e[4]) + "," + eps(-e[5]) + "," + eps(e[6]) + "," + eps(e[7]) + "," +
      eps(e[8]) + "," + eps(-e[9]) + "," + eps(e[10]) + "," + eps(e[11]) + "," +
      eps(e[12]*100) + "," + eps(-e[13]*100) + "," + eps(e[14]*100) + "," + eps(e[15]) + ")";
    if (camCss !== lastCam) {
      lastCam = camCss;
      camEl.style.transform = camCss;
    }
  };

  function showToast(msg) {
    const t = $("toast");
    if (!t) return;
    t.textContent = msg;
    t.classList.add("show");
    clearTimeout(window.__biliToastT);
    window.__biliToastT = setTimeout(() => t.classList.remove("show"), 3200);
  }

  function stopCaptureOnly() {
    if (capStream) {
      try { capStream.getTracks().forEach(tr => tr.stop()); } catch {}
      capStream = null;
    }
    if (capVid) {
      try { capVid.pause(); capVid.srcObject = null; } catch {}
      capVid = null;
    }
    capVolRow.hidden = true;
  }

  let cdTimer = 0;
  let cdTickT = 0;

  function parseSec(str) {
    const s = String(str || "").trim();
    if (!s) return 0;
    if (/^\d+$/.test(s)) return Math.max(0, Math.min(36000, parseInt(s, 10)));
    const parts = s.split(":").map(x => parseInt(x, 10));
    if (parts.some(isNaN) || parts.length > 3) return 0;
    let sec = 0;
    for (const p of parts) sec = sec * 60 + Math.max(0, p);
    return Math.min(36000, sec);
  }
  function fmtSec(sec) {
    sec = Math.max(0, Math.floor(sec || 0));
    const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), ss = sec % 60;
    const mm = String(m).padStart(2, "0"), s2 = String(ss).padStart(2, "0");
    return h > 0 ? (h + ":" + mm + ":" + s2) : (mm + ":" + s2);
  }
  function roomPosition(media) {
    return Math.min(36000,media.sec+Math.max(0,(room.now()-media.at)/1000));
  }

  function cancelVidCd() {
    if (cdTimer) { clearTimeout(cdTimer); cdTimer = 0; }
    if (cdTickT) { clearInterval(cdTickT); cdTickT = 0; }
    if (vidCdEl) vidCdEl.classList.remove("show");
  }
  function runVidCd(label, cdMs, onDone) {
    cancelVidCd();
    const dur = Math.max(0, Math.min(5000, cdMs));
    const endAt = performance.now() + dur;
    if (vidCdInfo) vidCdInfo.textContent = label;
    if (vidCdEl) vidCdEl.classList.add("show");
    const tick = () => {
      const rem = endAt - performance.now();
      if (rem <= 0) {
        if (vidCdNum) vidCdNum.textContent = "▶";
        clearInterval(cdTickT); cdTickT = 0;
        return;
      }
      if (vidCdNum) vidCdNum.textContent = String(Math.ceil(rem / 1000));
    };
    tick();
    cdTickT = setInterval(tick, 90);
    cdTimer = setTimeout(() => {
      cdTimer = 0;
      if (cdTickT) { clearInterval(cdTickT); cdTickT = 0; }
      if (vidCdNum) vidCdNum.textContent = "▶";
      onDone && onDone();
      setTimeout(() => { if (!cdTimer && vidCdEl) vidCdEl.classList.remove("show"); }, 520);
    }, dur);
  }

  function loadVideo(media, shared) {
    endLocalVideoControl?.();
    stopCaptureOnly();
    const live=media.type==="live";
    const src=new URL(live?liveOrigin+"/blackboard/live/live-activity-player.html":"https://player.bilibili.com/player.html");
    const params=live ? {cid:media.room_id,enableCtrlUI:shared?0:1,enableAutoPlayTips:1,danmaku:0,entrance:0,recommend:0} :
      {isOutside:"true",bvid:media.bv,p:media.p,t:Math.floor(shared?roomPosition(media):media.sec),high_quality:1,
       danmaku:media.dm?1:0,autoplay:shared?1:0,muted:0};
    src.search=new URLSearchParams(params);
    const ifr = document.createElement("iframe");
    ifr.src = src.href;
    ifr.title=live?words("B 站直播","Bilibili ライブ"):words("B 站视频","Bilibili 動画");
    ifr.setAttribute("scrolling", "no");
    ifr.setAttribute("frameborder", "no");
    ifr.setAttribute("allow", "autoplay; encrypted-media; fullscreen");
    ifr.referrerPolicy = "no-referrer";
    if(shared){ifr.dataset.roomVideo="true";ifr.tabIndex=-1;ifr.style.pointerEvents="none"}
    currentMedia=media;
    currentFrame=ifr;
    openingPlayer=shared&&!live;
    liveNotice="";
    if(openingPlayer)ifr.addEventListener("load",()=>{
      if(currentFrame!==ifr)return;
      openingPlayer=false;
      updUI();
    },{once:true});
    scrEl.replaceChildren(ifr);

    active = true;
    mode = "bili";
    stageEl.classList.add("on");
    stageEl.style.visibility = "visible";
    applySize();
    updUI();
  }

  async function startCapture() {
    if(room.state.joined)return;
    cancelLiveLookup();
    updUI();
    if (!navigator.mediaDevices || !navigator.mediaDevices.getDisplayMedia) {
      showToast(location.protocol === "file:"
        ? T("ローカル file:// では画面共有を使えません。HTTPS ページまたは localhost で開いてください")
        : T("このブラウザは画面キャプチャに対応していません（PC版 Chrome / Edge 推奨）"));
      return;
    }
    const wantAudio = !!capAudioChk.checked;
    let stream = null;
    try {
      const constraints = {
        video: { cursor: "never", frameRate: { ideal: 60, max: 60 } },
        audio: wantAudio ? { suppressLocalAudioPlayback: true, echoCancellation: false, noiseSuppression: false, autoGainControl: false } : false,
        selfBrowserSurface: "exclude",
        surfaceSwitching: "include",
        preferCurrentTab: false
      };
      try {
        stream = await navigator.mediaDevices.getDisplayMedia(constraints);
      } catch (err) {
        if (err && (err.name === "TypeError" || err.name === "OverconstrainedError")) {
          stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: wantAudio });
        } else {
          throw err;
        }
      }
    } catch (err) {
      if (err && (err.name === "NotAllowedError" || err.name === "AbortError")) return;
      showToast(T("このブラウザは画面キャプチャに対応していません（PC版 Chrome / Edge 推奨）"));
      return;
    }
    if (!stream) return;
    if(room.state.joined){stream.getTracks().forEach(track=>track.stop());return}

    stopCaptureOnly();
    savePrefs();
    capStream = stream;

    const v = document.createElement("video");
    v.autoplay = true;
    v.playsInline = true;
    v.classList.toggle("cover", capCoverChk.checked);
    const hasAudio = wantAudio && stream.getAudioTracks().length > 0;
    v.muted = !hasAudio;
    v.volume = (+capVolEl.value || 100) / 100;
    capVolRow.hidden = !hasAudio;
    v.srcObject = stream;
    capVid = v;

    scrEl.textContent = "";
    scrEl.appendChild(v);
    currentFrame=null;
    currentMedia=null;
    openingPlayer=false;
    liveNotice="";
    v.play().catch(() => {});

    const vTrack = stream.getVideoTracks()[0];
    if (vTrack) {
      vTrack.addEventListener("ended", () => {
        if (capStream === stream) closeVideo(true);
      });
    }

    active = true;
    mode = "capture";
    stageEl.classList.add("on");
    stageEl.style.visibility = "visible";
    applySize();
    updUI();
    panel.classList.remove("open");
    vidBtn.setAttribute("aria-expanded", "false");
    showToast(T("ステージ大屏に投影しました！元タブで「ウェブ全画面」にすると最適です"));
  }

  function closeVideo(fromCaptureEnd, silent=false) {
    endLocalVideoControl?.();
    const wasCap = mode === "capture";
    stopCaptureOnly();
    active = false;
    mode = "";
    currentFrame=null;
    currentMedia=null;
    openingPlayer=false;
    liveNotice="";
    scrEl.textContent = "";
    stageEl.classList.remove("on");
    if (window.__setBili3D) window.__setBili3D(false, false, void 0, void 0, false, false);
    updUI();
    if(!silent)showToast((fromCaptureEnd || wasCap) ? T("画面キャプチャを終了しました") : T("背景動画を閉じました"));
  }

  function hideVideoPanel() {
    panel.classList.remove("open");
    vidBtn.setAttribute("aria-expanded", "false");
  }

  async function requestVideo() {
    const state=room.state;
    if((state.joined&&!state.host)||liveLookup)return;
    let media=parseBili(inp.value);
    if(!media){
      showToast(words("请输入 BV 号、B 站视频或直播链接","BV番号、動画またはライブのURLを入力してください"));
      inp.focus();
      return;
    }
    if(media.publicId){
      const controller=new AbortController();
      const lookup={controller,joined:state.joined,hostId:state.host_id};
      liveLookup=lookup;
      updUI();
      const roomId=await resolveLiveRoom(media.publicId,controller);
      if(liveLookup!==lookup)return;
      liveLookup=null;
      updUI();
      media={type:"live",room_id:roomId};
    }
    if(media.type==="vod"&&state.joined&&syncTimeIn.value.trim())media.sec=parseSec(syncTimeIn.value);
    savePrefs();
    if(state.joined){
      if(room.set("video",{...media,delay:media.type==="vod"?3000:0}))hideVideoPanel();
      return;
    }
    loadVideo(media,false);
    hideVideoPanel();
    if(media.type==="vod")showToast(T("背景スクリーンに動画を読み込みました！再生ボタンを押してください"));
  }

  function syncVideo(state) {
    if(liveLookup && (state.joined!==liveLookup.joined || state.host_id!==liveLookup.hostId || (state.joined&&!state.host))){
      cancelLiveLookup();
    }
    if(state.joined&&!wasInRoom){
      soloDraft=inp.value;
      soloVideo=currentMedia;
      wasInRoom=true;
      if(active)closeVideo(false,true);
    }
    if(!state.joined&&wasInRoom){
      wasInRoom=false;
      soloVideo=null;
      roomVideoKey=null;
      inp.value=soloDraft;
      syncTimeIn.value="";
      cancelVidCd();
      if(active)closeVideo(false,true);
    }
    if(state.ready){
      const media=state.video;
      if(!state.host)inp.value=media?sourceUrl(media):"";
      if(media?.type==="vod"&&!state.host)dmChk.checked=media.dm;
      if(state.host&&!media&&soloVideo)room.set("video",{...soloVideo,delay:soloVideo.type==="vod"?3000:0});
      soloVideo=null;
      const key=media ? JSON.stringify(media) : null;
      if(key!==roomVideoKey){
        roomVideoKey=key;
        cancelVidCd();
        if(!media){
          if(active)closeVideo(false,true);
        }else{
          const delay=media.at-room.now();
          const play=()=>{if(roomVideoKey===key)loadVideo(media,true)};
          if(delay>100){
            const title=media.type==="live"?media.room_id:media.bv+" · "+fmtSec(media.sec);
            runVidCd(title,delay,play);
          }else play();
        }
      }
    }
    updUI();
  }

  syncCdOnlyBtn.addEventListener("click", () => {
    if(!room.state.host)return;
    const myName = ($("meName") && $("meName").value.trim()) || T("ゲスト");
    window.__emitAct?.("vcd",{cd:3000});
    hideVideoPanel();
    window.__onRoomVideoCountdown(myName,3000);
  });
  window.__onRoomVideoCountdown=(name,delay)=>{
    if(room.state.video?.at>room.now()&&cdTimer)return;
    const label="⏱ "+name+" "+T("全員3秒カウントダウン！");
    window.__chatSys?.(label);
    runVidCd(label,delay||3000,()=>showToast(T("同時再生スタート！")));
  };

  syncCatchBtn.addEventListener("click", () => {
    const media=room.state.joined?room.state.video:currentMedia;
    if(!media)return;
    if(media.type==="live"&&(liveNotice==="muted"||liveNotice==="blocked")){
      for(const action of [{type:"play",value:true},{type:"changeVolume",value:{volume:80}}]){
        currentFrame?.contentWindow?.postMessage("setPlayer-"+JSON.stringify(action),liveOrigin);
      }
      return;
    }
    if(room.state.joined&&media.at>room.now())return;
    loadVideo(media,room.state.joined);
  });

  function allowLocalVideoControl(hint) {
    const frame=currentFrame;
    if(currentMedia?.type!=="vod"||!frame?.dataset.roomVideo)return;
    endLocalVideoControl?.();
    // A blocked cross-origin player needs an actual click inside its own frame.
    frame.style.pointerEvents="auto";
    const lock=()=>{
      clearTimeout(timer);
      frame.removeEventListener("pointerleave",relockAfterExit);
      frame.style.pointerEvents="none";
      if(document.activeElement===frame)frame.blur();
      endLocalVideoControl=null;
    };
    const relockAfterExit=()=>{
      clearTimeout(timer);
      // Let Bilibili receive the pointer exit before removing the frame from hit testing.
      timer=setTimeout(lock,100);
    };
    let timer=setTimeout(lock,15000);
    endLocalVideoControl=lock;
    frame.addEventListener("pointerleave",relockAfterExit,{once:true});
    hideVideoPanel();
    showToast(hint);
  }

  localPlayBtn.addEventListener("click", () => {
    allowLocalVideoControl(words("点击舞台画面里的播放或音量按钮","舞台画面の再生ボタンか音量ボタンを押してください"));
  });
  hideControlsBtn.addEventListener("click", () => {
    allowLocalVideoControl(words("把鼠标移入舞台画面，稍停后再移出","舞台画面にカーソルを合わせてから、少し待って外してください"));
  });

  window.addEventListener("roommediachange",event=>syncVideo(event.detail));
  window.addEventListener("message",event=>{
    if(event.origin!==liveOrigin||event.source!==currentFrame?.contentWindow||currentMedia?.type!=="live"||
       typeof event.data!=="string"||!event.data.startsWith("playerOperation-"))return;
    let message;
    try{message=JSON.parse(event.data.slice("playerOperation-".length))}catch{return}
    if(message?.type==="MutePlay")liveNotice="muted";
    else if(message?.type==="NotAutoPlay")liveNotice="blocked";
    else if(message?.type==="liveStateChange"&&message.value?.status===0)liveNotice="offline";
    else if(message?.type==="playing"&&liveNotice!=="muted")liveNotice="";
    else if(message?.type==="volumeChange"&&message.value?.value>0&&!message.value.disabled)liveNotice="";
    else return;
    updUI();
  });
  loadBtn.addEventListener("click",requestVideo);
  capBtn.addEventListener("click", startCapture);
  inp.addEventListener("input",()=>{
    cancelLiveLookup();
    updUI();
  });
  for(const input of [inp,syncTimeIn])input.addEventListener("keydown",e=>{
    if(e.key==="Enter"){e.preventDefault();requestVideo()}
  });
  closeBtn.addEventListener("click",()=>{
    cancelLiveLookup();
    updUI();
    if(!room.state.joined)closeVideo(false);
    else if(room.state.host)room.set("video",null);
  });

  hideChk.addEventListener("change", () => {
    savePrefs();
    if (active) applySize();
  });
  lightChk.addEventListener("change", () => {
    savePrefs();
    if (active) applySize();
  });
  stageChk.addEventListener("change", () => {
    savePrefs();
    if (active) applySize();
  });
  dmChk.addEventListener("change", () => {
    savePrefs();
    const media=room.state.joined?room.state.video:currentMedia;
    if(media?.type!=="vod")return;
    if(room.state.joined){
      if(room.state.host)room.set("video",{...media,sec:roomPosition(media),dm:dmChk.checked});
    }else loadVideo({...media,dm:dmChk.checked},false);
  });
  capAudioChk.addEventListener("change", savePrefs);
  capCoverChk.addEventListener("change", () => {
    savePrefs();
    if (capVid) capVid.classList.toggle("cover", capCoverChk.checked);
  });
  capVolEl.addEventListener("input", () => {
    capVolV.textContent = capVolEl.value + "%";
    if (capVid && !capVid.muted) capVid.volume = (+capVolEl.value || 0) / 100;
  });
  capVolEl.addEventListener("change", savePrefs);
  sizeEl.addEventListener("input", applySize);
  sizeEl.addEventListener("change", savePrefs);
  yEl.addEventListener("input", applySize);
  yEl.addEventListener("change", savePrefs);

  // Mutual exclusion with BGM / Settings / Room panels
  vidBtn.addEventListener("click", () => {
    const open = panel.classList.toggle("open");
    vidBtn.setAttribute("aria-expanded", open);
    if (open) {
      $("panel").classList.remove("open");
      $("setBtn").setAttribute("aria-expanded", "false");
      $("bgmPanel").classList.remove("open");
      $("bgmBtn").setAttribute("aria-expanded", "false");
      $("roomPanel").classList.remove("open");
    }
  });
  ["setBtn", "bgmBtn", "roomBtn", "hudBtn"].forEach(id => {
    const el = $(id);
    if (el) el.addEventListener("click", () => {
      panel.classList.remove("open");
      vidBtn.setAttribute("aria-expanded", "false");
    });
  });

  window.addEventListener("langchange", updUI);
  syncVideo(room.state);
})();
