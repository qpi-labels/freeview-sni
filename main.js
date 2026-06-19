const { app, BrowserWindow, ipcMain, Tray, Menu } = require('electron');
const path = require('path');
const net = require('net');
const dgram = require('dgram');
const os = require('os');
const { exec, execSync, execFile } = require('child_process');
const fs = require('fs');

// GPU 하드웨어 가속 비활성화: Chromium GPU 캐시 권한 충돌(Access Denied)로 인한 네이티브 크래시 원천 차단
app.disableHardwareAcceleration();

// 관리자(Administrator) 권한 실행 시 Chromium 샌드박스 초기화 실패로 렌더러 프로세스가 크래시하는 문제 해결
// requireAdministrator 매니페스트와 Chromium 샌드박스는 호환되지 않음
app.commandLine.appendSwitch('no-sandbox');

let mainWindow = null;
let isServiceRunning = false;
let proxyServer = null;
let tray = null;
global.interfaceName = null;
const logs = [];

// 서비스 상태 파일: 비정상 종료 감지용
function getStateFilePath() {
  try {
    return path.join(app.getPath('userData'), 'service_state.json');
  } catch (e) {
    return path.join(os.tmpdir(), 'freeview-service-state.json');
  }
}

function saveServiceState(running) {
  try {
    const data = JSON.stringify({ running, pid: process.pid, timestamp: Date.now() });
    fs.writeFileSync(getStateFilePath(), data);
  } catch (e) { /* ignore */ }
}

function loadServiceState() {
  try {
    const data = fs.readFileSync(getStateFilePath(), 'utf-8');
    return JSON.parse(data);
  } catch (e) {
    return { running: false };
  }
}

// 네트워크 인터페이스 이름 폴백: getLocalIP 실패 시에도 인터페이스 이름을 찾을 수 있도록
function getInterfaceNameFallback() {
  try {
    const interfaces = os.networkInterfaces();
    for (const name of Object.keys(interfaces)) {
      for (const netInfo of interfaces[name]) {
        if (!netInfo.internal && netInfo.family === 'IPv4' && netInfo.address !== '127.0.0.1') {
          return name;
        }
      }
    }
  } catch (e) { /* ignore */ }
  return null;
}

const EXTERNAL_DNS_PRIMARY = "1.1.1.1";
const EXTERNAL_DNS_SECONDARY = "8.8.8.8";
const PROXY_LISTEN_IP = "127.0.0.1";
const PROXY_LISTEN_PORT = 8080;
const BUFFER_SIZE = 32768;

const refreshExePath = app.isPackaged 
  ? path.join(process.resourcesPath, 'app.asar.unpacked', 'refresh-proxy.exe') 
  : path.join(__dirname, 'refresh-proxy.exe');

const iconPath = app.isPackaged 
  ? path.join(process.resourcesPath, 'app.asar.unpacked', 'logo.ico') 
  : path.join(__dirname, 'logo.ico');

let validIconPath = null;
try {
  if (fs.existsSync(iconPath)) {
    validIconPath = iconPath;
  }
} catch (e) {
  // ignore
}

let logFilePath = null;
function getLogFilePath() {
  if (!logFilePath) {
    try {
      logFilePath = path.join(app.getPath('userData'), 'app.log');
    } catch (e) {
      logFilePath = path.join(os.tmpdir(), 'freeview-app.log');
    }
  }
  return logFilePath;
}

function writeLogToFile(msg) {
  try {
    const time = new Date().toLocaleTimeString('ko-KR', { hour12: false });
    fs.appendFileSync(getLogFilePath(), `[${time}] ${msg}\n`);
  } catch (e) {
    // ignore
  }
}

function addLog(msg) {
  const time = new Date().toLocaleTimeString('ko-KR', { hour12: false });
  const formatted = `[${time}] ${msg}`;
  logs.push(formatted);
  writeLogToFile(msg);
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('log-update', formatted);
  }
}

function updateStatus(status) {
  isServiceRunning = status;
  saveServiceState(status);
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('status-update', status);
  }
  if (tray) {
    tray.setToolTip(status ? 'FreeView — 보호 활성화' : 'FreeView — 대기 중');
  }
  updateTrayMenu();
}

function getLocalIP() {
  return new Promise((resolve, reject) => {
    const socket = dgram.createSocket('udp4');
    const timeout = setTimeout(() => {
      try {
        socket.close();
      } catch (e) {}
      reject(new Error("getLocalIP timeout"));
    }, 1500);

    socket.connect(80, '1.1.1.1', () => {
      clearTimeout(timeout);
      try {
        const ip = socket.address().address;
        socket.close();
        resolve(ip);
      } catch (e) {
        reject(e);
      }
    });
    socket.on('error', (err) => {
      clearTimeout(timeout);
      try {
        socket.close();
      } catch (e) {}
      reject(err);
    });
  });
}

// OS 네트워크 인터페이스를 사용하여 IP에 매칭되는 인터페이스 이름 즉각 파싱 (1ms 미만 소요)
function queryInterfaceName(localIp) {
  return new Promise((resolve) => {
    try {
      const interfaces = os.networkInterfaces();
      for (const name of Object.keys(interfaces)) {
        for (const netInfo of interfaces[name]) {
          if (netInfo.address === localIp) {
            resolve(name);
            return;
          }
        }
      }
    } catch (e) {
      // fallback
    }
    resolve(null);
  });
}

// C#으로 빌드된 네이티브 exe를 호출해 시스템 프록시 설정을 5ms 만에 즉시 반영
function refreshProxySettings() {
  return new Promise((resolve) => {
    execFile(refreshExePath, [], { windowsHide: true }, (err) => {
      if (err) {
        // exe가 없거나 오류 시 기존의 느린 powershell 방식으로 폴백
        const refreshCode = '[DllImport("wininet.dll", SetLastError = true)] public static extern bool InternetSetOption(IntPtr hInternet, int dwOption, IntPtr lpBuffer, int dwBufferLength);';
        const refreshCmd = `powershell -NoProfile -NonInteractive -Command "$code = '${refreshCode}'; $type = Add-Type -MemberDefinition $code -Name 'WinInet' -Namespace 'Win32' -PassThru; $type::InternetSetOption(0, 39, 0, 0); $type::InternetSetOption(0, 37, 0, 0)"`;
        exec(refreshCmd, { windowsHide: true }, () => resolve());
      } else {
        resolve();
      }
    });
  });
}

// 8080 포트를 점유 중인 기존 프로세스를 찾아 강제 종료 (EADDRINUSE 오류 완벽 예방)
function freePort8080() {
  return new Promise((resolve) => {
    exec('netstat -ano | findstr :8080', { windowsHide: true }, (err, stdout) => {
      if (err || !stdout) {
        resolve();
        return;
      }
      const lines = stdout.split('\n');
      const pidsToKill = new Set();
      for (const line of lines) {
        if (line.includes('LISTENING') || line.includes('8080')) {
          const parts = line.trim().split(/\s+/);
          const pid = parts[parts.length - 1];
          if (pid && !isNaN(pid) && parseInt(pid) > 0) {
            pidsToKill.add(parseInt(pid));
          }
        }
      }
      
      const killPromises = Array.from(pidsToKill).map((pid) => {
        if (pid === process.pid) return Promise.resolve(); // 자기 자신 제외
        return new Promise((resolveKill) => {
          exec(`taskkill /F /PID ${pid}`, { windowsHide: true }, () => resolveKill());
        });
      });
      
      Promise.all(killPromises).then(() => {
        resolve();
      });
    });
  });
}

// 4개의 netsh 설정을 병렬로 동시 실행하여 DNS 설정 속도 극대화 (약 1.6초 -> 0.4초 단축)
function setDNS(name) {
  addLog("DNS 라우팅 재설정 (Cloudflare)");
  const p1 = new Promise((r) => exec(`netsh interface ip set dns name="${name}" static ${EXTERNAL_DNS_PRIMARY}`, { windowsHide: true }, () => r()));
  const p2 = new Promise((r) => exec(`netsh interface ip add dns name="${name}" ${EXTERNAL_DNS_SECONDARY} index=2`, { windowsHide: true }, () => r()));
  const p3 = new Promise((r) => exec(`netsh interface ipv6 set dns name="${name}" static 2606:4700:4700::1111`, { windowsHide: true }, () => r()));
  const p4 = new Promise((r) => exec(`netsh interface ipv6 add dns name="${name}" ${EXTERNAL_DNS_SECONDARY} index=2`, { windowsHide: true }, () => r()));
  return Promise.all([p1, p2, p3, p4]);
}

// DNS 설정을 병렬로 동시 복구
function restoreDNS(name) {
  addLog("DNS 설정 복원 (DHCP)");
  const p1 = new Promise((r) => exec(`netsh interface ip set dns name="${name}" dhcp`, { windowsHide: true }, () => r()));
  const p2 = new Promise((r) => exec(`netsh interface ipv6 set dns name="${name}" dhcp`, { windowsHide: true }, () => r()));
  return Promise.all([p1, p2]);
}

function setProxy() {
  return new Promise((resolve) => {
    addLog("SNI 터널링 활성화");
    const proxyStr = `${PROXY_LISTEN_IP}:${PROXY_LISTEN_PORT}`;
    exec(`reg add "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings" /v ProxyEnable /t REG_DWORD /d 1 /f`, { windowsHide: true }, () => {
      exec(`reg add "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings" /v ProxyServer /t REG_SZ /d "${proxyStr}" /f`, { windowsHide: true }, () => {
        refreshProxySettings().then(resolve);
      });
    });
  });
}

function restoreProxy() {
  return new Promise((resolve) => {
    addLog("터널링 해제");
    exec(`reg add "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings" /v ProxyEnable /t REG_DWORD /d 0 /f`, { windowsHide: true }, () => {
      refreshProxySettings().then(resolve);
    });
  });
}

function startProxyServer() {
  return new Promise((resolve, reject) => {
    proxyServer = net.createServer((clientSocket) => {
      clientSocket.setNoDelay(true);
      
      clientSocket.once('data', (requestBuffer) => {
        const requestStr = requestBuffer.toString('utf-8');
        const lines = requestStr.split('\n');
        if (lines.length === 0) {
          clientSocket.destroy();
          return;
        }
        
        const firstLine = lines[0].trim();
        if (firstLine.includes('CONNECT')) {
          const parts = firstLine.split(' ');
          if (parts.length < 2) {
            clientSocket.destroy();
            return;
          }
          
          const hostPort = parts[1];
          if (!hostPort.includes(':')) {
            clientSocket.destroy();
            return;
          }
          
          const [host, portStr] = hostPort.split(':');
          const port = parseInt(portStr);
          
          clientSocket.pause(); // Pause reading until target is connected
          
          const targetSocket = net.connect(port, host, () => {
            clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
            clientSocket.resume(); // Resume client socket reading
            
            let isFirstUpstream = true;
            
            clientSocket.on('data', (data) => {
              if (isFirstUpstream) {
                isFirstUpstream = false;
                
                // TLS Record Header(5바이트)를 분할 전송하여 OS의 TCP 결합(Coalescing) 방지 및 SNI 차단 우회
                const splitIndex = Math.min(data.length, 5);
                const firstChunk = data.subarray(0, splitIndex);
                const secondChunk = data.subarray(splitIndex);
                
                targetSocket.write(firstChunk);
                if (secondChunk.length > 0) {
                  clientSocket.pause();
                  setTimeout(() => {
                    if (!targetSocket.destroyed && !clientSocket.destroyed) {
                      targetSocket.write(secondChunk, () => {
                        if (!clientSocket.destroyed) {
                          clientSocket.resume();
                        }
                      });
                    } else {
                      if (!clientSocket.destroyed) {
                        clientSocket.resume();
                      }
                    }
                  }, 5);
                }
              } else {
                targetSocket.write(data);
              }
            });
            
            targetSocket.on('data', (data) => {
              clientSocket.write(data);
            });
          });
          
          targetSocket.on('error', () => {
            clientSocket.destroy();
          });
          
          clientSocket.on('error', () => {
            targetSocket.destroy();
          });
          
          clientSocket.on('close', () => {
            targetSocket.destroy();
          });
          
          clientSocket.on('close', () => {
            clientSocket.destroy();
          });
        } else {
          clientSocket.destroy();
        }
      });
    });
    
    proxyServer.on('error', (err) => {
      reject(err);
    });
    
    proxyServer.listen(PROXY_LISTEN_PORT, PROXY_LISTEN_IP, () => {
      resolve();
    });
  });
}

function stopProxyServer() {
  if (proxyServer) {
    proxyServer.close();
    proxyServer = null;
  }
}

async function startService() {
  try {
    addLog("System initializing...");
    
    if (!global.interfaceName) {
      const ip = await getLocalIP();
      const name = await queryInterfaceName(ip);
      if (!name) {
        addLog("Error: No active interface found.");
        updateStatus(false);
        return;
      }
      global.interfaceName = name;
      addLog(`인터페이스 감지: ${name}`);
    }
    
    // 빠른 부팅: 일단 포트 바인딩 시도, 충돌(EADDRINUSE) 시에만 netstat(느림)를 통한 프로세스 정리 후 재시도
    try {
      await startProxyServer();
    } catch (err) {
      if (err.code === 'EADDRINUSE') {
        addLog("포트 8080 점유 감지. 충돌 프로세스 정리 중...");
        await freePort8080();
        await startProxyServer();
      } else {
        throw err;
      }
    }
    
    await setDNS(global.interfaceName);
    await setProxy();
    
    addLog("✓ Service is fully operational.");
    updateStatus(true);
  } catch (err) {
    addLog(`서비스 활성화 오류: ${err.message}`);
    updateStatus(false);
  }
}

async function stopService() {
  try {
    addLog("Stopping services...");
    stopProxyServer();
    if (global.interfaceName) {
      await restoreDNS(global.interfaceName);
    }
    await restoreProxy();
    addLog("✓ System standby.");
    updateStatus(false);
  } catch (err) {
    addLog(`서비스 해제 오류: ${err.message}`);
  }
}

function stopServiceSync() {
  try {
    stopProxyServer();
    execSync(`reg add "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings" /v ProxyEnable /t REG_DWORD /d 0 /f`, { windowsHide: true });
    
    try {
      execSync(`"${refreshExePath}"`, { windowsHide: true });
    } catch (e) {
      const refreshCode = '[DllImport("wininet.dll", SetLastError = true)] public static extern bool InternetSetOption(IntPtr hInternet, int dwOption, IntPtr lpBuffer, int dwBufferLength);';
      execSync(`powershell -NoProfile -NonInteractive -Command "$code = '${refreshCode}'; $type = Add-Type -MemberDefinition $code -Name 'WinInet' -Namespace 'Win32' -PassThru; $type::InternetSetOption(0, 39, 0, 0); $type::InternetSetOption(0, 37, 0, 0)"`, { windowsHide: true });
    }
    
    if (global.interfaceName) {
      execSync(`netsh interface ip set dns name="${global.interfaceName}" dhcp`, { windowsHide: true });
      execSync(`netsh interface ipv6 set dns name="${global.interfaceName}" dhcp`, { windowsHide: true });
    }
  } catch (e) {
    // ignore
  }
}

async function startupCleanup() {
  try {
    writeLogToFile("startupCleanup: Starting self-heal cleanup...");
    const prevState = loadServiceState();
    
    if (prevState.running) {
      writeLogToFile("startupCleanup: 이전 세션 비정상 종료 감지! 긴급 복구 시작...");
      addLog("⚠ 비정상 종료 감지 → 네트워크 설정 복구 중...");
    } else {
      addLog("System initializing...");
    }
    
    // 1. 프록시 즉시 해제 (인터넷 연결 최우선 복구)
    exec(`reg add "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings" /v ProxyEnable /t REG_DWORD /d 0 /f`, { windowsHide: true }, () => {
      refreshProxySettings();
    });
    
    // 2. 인터페이스 이름 탐지 (UDP 폴백 포함)
    let name = null;
    try {
      const ip = await getLocalIP();
      name = await queryInterfaceName(ip);
    } catch (e) {
      writeLogToFile(`startupCleanup: getLocalIP failed (${e.message}), using fallback...`);
      name = getInterfaceNameFallback();
    }
    
    if (name) {
      global.interfaceName = name;
      addLog(`인터페이스 감지: ${name}`);
      await restoreDNS(name);
    } else {
      writeLogToFile("startupCleanup: 활성 네트워크 인터페이스를 찾지 못함.");
    }
    
    saveServiceState(false);
    addLog(prevState.running ? "✓ 네트워크 설정 복구 완료." : "✓ System standby (Clean start).");
  } catch (e) {
    addLog(`자가 치유 실패: ${e.message}`);
  }
}

function createTray() {
  try {
    writeLogToFile(`createTray: Entered. validIconPath = ${validIconPath}`);
    if (validIconPath) {
      tray = new Tray(validIconPath);
      tray.setToolTip('FreeView — 대기 중');
      updateTrayMenu();
      
      tray.on('double-click', () => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.show();
          mainWindow.focus();
        }
      });
      writeLogToFile("createTray: Tray creation complete.");
    } else {
      writeLogToFile("Warning: logo.ico not found, skipping tray icon creation.");
    }
  } catch (e) {
    writeLogToFile(`Tray creation failed: ${e.message}`);
  }
}

function updateTrayMenu() {
  if (!tray) return;
  const statusLabel = isServiceRunning ? '● 보호 활성화' : '○ 대기 중';
  const contextMenu = Menu.buildFromTemplate([
    { label: 'FreeView 2.0.0', enabled: false },
    { label: statusLabel, enabled: false },
    { type: 'separator' },
    { label: '앱 열기', click: () => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.show();
          mainWindow.focus();
        }
      }
    },
    { label: isServiceRunning ? '▣ 서비스 중지' : '▶ 서비스 시작', click: async () => {
        if (isServiceRunning) {
          await stopService();
        } else {
          await startService();
        }
      }
    },
    { type: 'separator' },
    { label: '종료', click: () => {
        saveServiceState(false);
        stopServiceSync();
        app.quit();
      }
    }
  ]);
  tray.setContextMenu(contextMenu);
}

async function clearChromiumCaches() {
  writeLogToFile("clearChromiumCaches: Starting cache cleanup...");
  try {
    const userDataPath = app.getPath('userData');
    writeLogToFile(`clearChromiumCaches: UserData path is ${userDataPath}`);
    const cacheDirs = [
      path.join(userDataPath, 'Cache'),
      path.join(userDataPath, 'GPUCache'),
      path.join(userDataPath, 'Code Cache'),
      path.join(userDataPath, 'DawnGraphiteCache'),
      path.join(userDataPath, 'DawnWebGPUCache')
    ];

    const deletePromises = cacheDirs.map(async (dir) => {
      try {
        const exists = await fs.promises.access(dir).then(() => true).catch(() => false);
        if (exists) {
          writeLogToFile(`clearChromiumCaches: Deleting ${dir}...`);
          await fs.promises.rm(dir, { recursive: true, force: true });
          writeLogToFile(`clearChromiumCaches: Deleted ${dir}`);
        }
      } catch (e) {
        writeLogToFile(`clearChromiumCaches: Failed to delete ${dir} - ${e.message}`);
      }
    });

    await Promise.all(deletePromises);
  } catch (err) {
    writeLogToFile(`clearChromiumCaches: Critical failure during cache path resolution - ${err.message}`);
  }
}

function createWindow() {
  writeLogToFile("createWindow: Creating browser window...");
  writeLogToFile("createWindow: Checking tray icon...");
  if (!tray) {
    createTray();
  }
  writeLogToFile("createWindow: Tray check complete.");

  writeLogToFile(`createWindow: Instantiating BrowserWindow. icon path: ${validIconPath || 'undefined'}`);
  mainWindow = new BrowserWindow({
    width: 380,
    height: 600,
    frame: false,
    resizable: false,
    show: false,
    skipTaskbar: true,
    icon: validIconPath || undefined,
    backgroundColor: '#1a1a2e',
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: false,
      preload: path.join(__dirname, 'preload.js')
    }
  });
  writeLogToFile("createWindow: BrowserWindow instantiated.");

  // 콘텐츠가 완전히 렌더링된 후에만 창을 표시 (빈 테두리 깜빡임 방지)
  let windowShown = false;
  const showWindow = () => {
    if (!windowShown && mainWindow && !mainWindow.isDestroyed()) {
      windowShown = true;
      mainWindow.show();
      writeLogToFile("createWindow: Window shown.");
    }
  };
  mainWindow.once('ready-to-show', showWindow);
  // 만약 ready-to-show가 5초 내에 발생하지 않으면 강제로 표시 (안전장치)
  setTimeout(showWindow, 5000);

  if (app.isPackaged) {
    const htmlPath = path.join(__dirname, 'dist', 'index.html');
    writeLogToFile(`createWindow: Loading file: ${htmlPath}`);
    mainWindow.loadFile(htmlPath).catch((err) => {
      writeLogToFile(`createWindow: loadFile FAILED: ${err.message}`);
    });
    writeLogToFile("createWindow: loadFile call dispatched.");
  } else {
    writeLogToFile("createWindow: Loading dev URL http://localhost:3000");
    mainWindow.loadURL('http://localhost:3000');
    writeLogToFile("createWindow: loadURL call complete.");
  }

  mainWindow.webContents.on('console-message', (event, level, message, line, sourceId) => {
    console.log(`[Renderer] ${message} (${sourceId}:${line})`);
  });

  mainWindow.webContents.once('did-finish-load', () => {
    writeLogToFile("createWindow: did-finish-load event received.");
    startupCleanup();
  });

  // 렌더러 프로세스 충돌 진단
  mainWindow.webContents.on('did-fail-load', (event, errorCode, errorDescription) => {
    writeLogToFile(`RENDERER FAIL-LOAD: code=${errorCode} desc=${errorDescription}`);
  });

  mainWindow.webContents.on('render-process-gone', (event, details) => {
    writeLogToFile(`RENDERER GONE: reason=${details.reason} exitCode=${details.exitCode}`);
  });

  mainWindow.on('unresponsive', () => {
    writeLogToFile("WINDOW UNRESPONSIVE detected.");
  });
}


// X 버튼 클릭 시 완전 종료하는 대신 시스템 트레이(알림 영역)로 창 숨김 처리
ipcMain.on('window-close', () => {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.hide();
  }
});

// 최소화 시에도 트레이로 숨기기
ipcMain.on('window-minimize', () => {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.hide();
  }
});

ipcMain.handle('toggle-service', async () => {
  if (isServiceRunning) {
    await stopService();
  } else {
    await startService();
  }
  return isServiceRunning;
});

ipcMain.handle('get-initial-state', () => {
  return {
    isServiceRunning,
    logs
  };
});

app.whenReady().then(async () => {
  writeLogToFile("app.whenReady: Application initialized. Cleaning caches...");
  await clearChromiumCaches();
  writeLogToFile("app.whenReady: Cache cleanup complete. Spawning window...");
  
  // Windows 시작 프로그램 자동 등록 (비정상 종료 후 부팅 시 네트워크 복구 보장)
  if (app.isPackaged) {
    try {
      app.setLoginItemSettings({ openAtLogin: true, args: ['--startup'] });
      writeLogToFile("app.whenReady: Auto-start registered.");
    } catch (e) {
      writeLogToFile(`app.whenReady: Auto-start registration failed: ${e.message}`);
    }
  }
  
  createWindow();
});

// 모든 창이 닫혀도 인스톨러 종료 방지 (시스템 트레이 상태 유지)
app.on('window-all-closed', (e) => {
  e.preventDefault();
});

process.on('exit', () => {
  stopServiceSync();
});

process.on('SIGINT', () => {
  stopServiceSync();
  process.exit(0);
});

process.on('SIGTERM', () => {
  stopServiceSync();
  process.exit(0);
});

process.on('unhandledRejection', (reason, promise) => {
  writeLogToFile(`UNHANDLED REJECTION: ${reason}`);
});

process.on('uncaughtException', (err) => {
  console.error(err);
  writeLogToFile(`CRITICAL ERROR: ${err.stack || err.message}`);
  // 네트워크 설정 복구 후 앱 유지 (즉시 종료하지 않음)
  try {
    stopServiceSync();
    saveServiceState(false);
  } catch (e) { /* ignore */ }
});
