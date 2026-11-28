'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const browserRuntimeManager = require('../modules/browserRuntimeManager.js');

function writeDummyFile(filePath) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, 'dummy', 'utf8');
}

function withTempWorkspace(fn) {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vcp-brm-exe-'));
    try {
        return fn(tmpRoot);
    } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
}

test('preferChromeForTesting=true 按版本号数值倒序优先选用最新可用的 Chrome for Testing，并跳过缺失可执行文件的目录与 headless-shell', () => {
    withTempWorkspace((tmpRoot) => {
        const fakeHome = path.join(tmpRoot, 'home');
        const fakeProgramFiles = path.join(tmpRoot, 'ProgramFiles');
        const cacheRoot = path.join(fakeHome, '.cache', 'puppeteer');

        const sysChrome = path.join(fakeProgramFiles, 'Google', 'Chrome', 'Application', 'chrome.exe');
        const cft99 = path.join(cacheRoot, 'chrome', 'win64-99.0.4844.51', 'chrome-win64', 'chrome.exe');
        const cft138 = path.join(cacheRoot, 'chrome', 'win64-138.0.7204.168', 'chrome-win64', 'chrome.exe');
        const cft152 = path.join(cacheRoot, 'chrome', 'win64-152.0.7977.42', 'chrome-win64', 'chrome.exe');
        const headlessShell155 = path.join(cacheRoot, 'chrome-headless-shell', 'win64-155.0.0.1', 'chrome-headless-shell-win64', 'chrome-headless-shell.exe');
        const brokenHigherDir = path.join(cacheRoot, 'chrome', 'win64-160.0.0.1');

        writeDummyFile(sysChrome);
        writeDummyFile(cft99);
        writeDummyFile(cft138);
        writeDummyFile(cft152);
        writeDummyFile(headlessShell155);
        fs.mkdirSync(brokenHigherDir, { recursive: true });

        const options = {
            platform: 'win32',
            arch: 'x64',
            homeDir: fakeHome,
            projectRoot: tmpRoot,
            env: {
                PROGRAMFILES: fakeProgramFiles
            }
        };

        const cftCandidates = browserRuntimeManager.getChromeForTestingCandidates(options);
        assert.deepEqual(
            cftCandidates.map(p => path.relative(cacheRoot, p)),
            [
                path.join('chrome', 'win64-160.0.0.1', 'chrome-win64', 'chrome.exe'),
                path.join('chrome', 'win64-152.0.7977.42', 'chrome-win64', 'chrome.exe'),
                path.join('chrome', 'win64-138.0.7204.168', 'chrome-win64', 'chrome.exe'),
                path.join('chrome', 'win64-99.0.4844.51', 'chrome-win64', 'chrome.exe')
            ],
            '版本号应按数值降序排列（160 > 152 > 138 > 99）且不得包含 chrome-headless-shell'
        );

        const resolvedForExt = browserRuntimeManager.findChromeExecutable({
            ...options,
            preferChromeForTesting: true
        });
        assert.equal(resolvedForExt, cft152, '缺失二进制的 160 目录应被跳过，命中真实存在的最高版本 152');

        const resolvedDefault = browserRuntimeManager.findChromeExecutable(options);
        assert.equal(resolvedDefault, sysChrome, '非扩展场景默认应继续优先系统浏览器');
    });
});

test('VCP_BROWSER_EXECUTABLE_PATH 始终拥有最高优先级，高于 Chrome for Testing 与系统浏览器', () => {
    withTempWorkspace((tmpRoot) => {
        const fakeHome = path.join(tmpRoot, 'home');
        const fakeProgramFiles = path.join(tmpRoot, 'ProgramFiles');
        const customChrome = path.join(tmpRoot, 'custom', 'my-chrome.exe');
        const cft152 = path.join(fakeHome, '.cache', 'puppeteer', 'chrome', 'win64-152.0.7977.42', 'chrome-win64', 'chrome.exe');
        const sysChrome = path.join(fakeProgramFiles, 'Google', 'Chrome', 'Application', 'chrome.exe');

        writeDummyFile(customChrome);
        writeDummyFile(cft152);
        writeDummyFile(sysChrome);

        const resolved = browserRuntimeManager.findChromeExecutable({
            platform: 'win32',
            arch: 'x64',
            homeDir: fakeHome,
            projectRoot: tmpRoot,
            preferChromeForTesting: true,
            env: {
                PROGRAMFILES: fakeProgramFiles,
                VCP_BROWSER_EXECUTABLE_PATH: `"${customChrome}"`
            }
        });
        assert.equal(resolved, customChrome);
    });
});

test('无系统浏览器时非扩展场景应回退到 Chrome for Testing；无 CfT 时扩展场景应回退到系统浏览器', () => {
    withTempWorkspace((tmpRoot) => {
        const fakeHome = path.join(tmpRoot, 'home');
        const fakeProgramFiles = path.join(tmpRoot, 'ProgramFiles');
        const cft152 = path.join(fakeHome, '.cache', 'puppeteer', 'chrome', 'win64-152.0.7977.42', 'chrome-win64', 'chrome.exe');

        writeDummyFile(cft152);
        const fallbackToCft = browserRuntimeManager.findChromeExecutable({
            platform: 'win32',
            arch: 'x64',
            homeDir: fakeHome,
            projectRoot: tmpRoot,
            preferChromeForTesting: false,
            env: { PROGRAMFILES: fakeProgramFiles }
        });
        assert.equal(fallbackToCft, cft152);
    });

    withTempWorkspace((tmpRoot) => {
        const fakeHome = path.join(tmpRoot, 'home');
        const fakeProgramFiles = path.join(tmpRoot, 'ProgramFiles');
        const sysEdge = path.join(fakeProgramFiles, 'Microsoft', 'Edge', 'Application', 'msedge.exe');

        writeDummyFile(sysEdge);
        const fallbackToSystem = browserRuntimeManager.findChromeExecutable({
            platform: 'win32',
            arch: 'x64',
            homeDir: fakeHome,
            projectRoot: tmpRoot,
            preferChromeForTesting: true,
            env: { PROGRAMFILES: fakeProgramFiles }
        });
        assert.equal(fallbackToSystem, sysEdge);
    });
});

test('支持 PUPPETEER_CACHE_DIR、同版本架构优先级（win64 > win32；mac_arm > mac）以及 linux 布局', () => {
    withTempWorkspace((tmpRoot) => {
        const customCache = path.join(tmpRoot, 'custom-pptr');
        const win32Exe = path.join(customCache, 'chrome', 'win32-152.0.7977.42', 'chrome-win32', 'chrome.exe');
        const win64Exe = path.join(customCache, 'chrome', 'win64-152.0.7977.42', 'chrome-win64', 'chrome.exe');
        writeDummyFile(win32Exe);
        writeDummyFile(win64Exe);

        const winResolved = browserRuntimeManager.findChromeExecutable({
            platform: 'win32',
            arch: 'x64',
            homeDir: path.join(tmpRoot, 'empty-home'),
            projectRoot: tmpRoot,
            preferChromeForTesting: true,
            env: { PUPPETEER_CACHE_DIR: customCache }
        });
        assert.equal(winResolved, win64Exe);

        const macArmExe = path.join(
            customCache,
            'chrome',
            'mac_arm-152.0.7977.42',
            'chrome-mac-arm64',
            'Google Chrome for Testing.app',
            'Contents',
            'MacOS',
            'Google Chrome for Testing'
        );
        const macX64Exe = path.join(
            customCache,
            'chrome',
            'mac-152.0.7977.42',
            'chrome-mac-x64',
            'Google Chrome for Testing.app',
            'Contents',
            'MacOS',
            'Google Chrome for Testing'
        );
        writeDummyFile(macArmExe);
        writeDummyFile(macX64Exe);

        const macCandidates = browserRuntimeManager.getChromeForTestingCandidates({
            platform: 'darwin',
            arch: 'arm64',
            cacheDirs: [customCache]
        });
        assert.equal(macCandidates[0], macArmExe);
        assert.equal(macCandidates[1], macX64Exe);

        const linuxExe = path.join(customCache, 'chrome', 'linux-152.0.7977.42', 'chrome-linux64', 'chrome');
        writeDummyFile(linuxExe);
        const linuxCandidates = browserRuntimeManager.getChromeForTestingCandidates({
            platform: 'linux',
            arch: 'x64',
            cacheDirs: [customCache]
        });
        assert.deepEqual(linuxCandidates, [linuxExe]);
    });
});