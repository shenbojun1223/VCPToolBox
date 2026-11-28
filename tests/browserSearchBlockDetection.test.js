'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');

const browserSearch = require('../Plugin/BrowserSearch/BrowserSearch.js');
const {
    buildExtractionScript,
    buildPayload,
    formatSearchMarkdown
} = browserSearch._private;

async function runExtractionInSandbox({ engine, url, title, bodyText, containers = [], captchaElement = null, maxResults = 5 }) {
    const parsedUrl = new URL(url);
    const scriptBody = buildExtractionScript(engine, maxResults, 0);
    const wrapped = `(async () => {\n${scriptBody}\n})()`;

    const document = {
        title,
        body: { innerText: bodyText },
        querySelector(selector) {
            if (selector.includes('captcha') || selector.includes('turnstile')) {
                return captchaElement;
            }
            return null;
        },
        querySelectorAll(selector) {
            return containers.filter(node => node._matches.includes(selector));
        }
    };

    const sandbox = {
        URL,
        Date,
        Set,
        Math,
        Promise,
        setTimeout,
        location: {
            href: parsedUrl.href,
            hostname: parsedUrl.hostname,
            pathname: parsedUrl.pathname
        },
        document
    };

    return vm.runInNewContext(wrapped, sandbox, { timeout: 2000 });
}

function makeResultNode(selector, { title, href, snippet, cite }) {
    const titleEl = { innerText: title };
    const linkEl = { tagName: 'A', href, innerText: title, closest: () => linkEl };
    const snippetEl = { innerText: snippet };
    const citeEl = { innerText: cite };
    return {
        _matches: [selector],
        querySelector(sel) {
            if (sel === 'h2' || sel === 'h3' || sel === '.t') return titleEl;
            if (sel === 'h2 a' || sel === 'h3 a' || sel === 'a' || sel === 'a:has(h3)' || sel === '.t a') return linkEl;
            if (sel === '.b_caption p' || sel === '.VwiC3b' || sel === '.c-abstract') return snippetEl;
            if (sel === 'cite') return citeEl;
            return null;
        }
    };
}

test('Bing 中文挑战页（请解决以下难题）应判定为 blocked=true', async () => {
    const extracted = await runExtractionInSandbox({
        engine: 'bing_cn',
        url: 'https://cn.bing.com/search?q=test',
        title: 'Bing',
        bodyText: '跳至内容 Rewards 请解决以下难题以继续搜索'
    });
    assert.equal(extracted.blocked, true);
    assert.equal(extracted.blockReason, '/请解决以下难题/');
    assert.equal(extracted.resultCount, 0);
});

test('Bing 英文挑战页（Please solve the challenge below / One last step）应判定为 blocked=true', async () => {
    const extracted1 = await runExtractionInSandbox({
        engine: 'bing_global',
        url: 'https://www.bing.com/search?q=test',
        title: 'Bing',
        bodyText: 'Skip to content Rewards Please solve the challenge below to continue.'
    });
    assert.equal(extracted1.blocked, true);
    assert.equal(extracted1.blockReason, '/please solve the challenge below/i');

    const extracted2 = await runExtractionInSandbox({
        engine: 'bing_global',
        url: 'https://www.bing.com/search?q=test',
        title: 'One last step - Bing',
        bodyText: 'One last step before viewing search results'
    });
    assert.equal(extracted2.blocked, true);
    assert.equal(extracted2.blockReason, '/one last step/i');
});

test('Google sorry 页面与百度安全验证页面应判定为 blocked=true', async () => {
    const googleBlocked = await runExtractionInSandbox({
        engine: 'google',
        url: 'https://www.google.com/sorry/index?continue=https://www.google.com/search?q=test',
        title: 'https://www.google.com/search?q=test',
        bodyText: 'Our systems have detected unusual traffic from your computer network.'
    });
    assert.equal(googleBlocked.blocked, true);
    assert.equal(googleBlocked.blockReason, 'google_sorry_page');

    const baiduBlocked = await runExtractionInSandbox({
        engine: 'baidu',
        url: 'https://bioc-static.cdn.bcebos.com/pages/ds_svcp.html?biocOrigin=https://seccaptcha-gs.baidu.com',
        title: '百度安全验证',
        bodyText: '百度安全验证 请完成下方验证'
    });
    assert.equal(baiduBlocked.blocked, true);
    assert.equal(baiduBlocked.blockReason, 'baidu_seccaptcha_page');

    const baiduWappass = await runExtractionInSandbox({
        engine: 'baidu',
        url: 'https://wappass.baidu.com/static/captcha/tuxing.html',
        title: '安全验证',
        bodyText: '请完成验证'
    });
    assert.equal(baiduWappass.blocked, true);
    assert.equal(baiduWappass.blockReason, 'baidu_seccaptcha_page');

    const googleJpSorry = await runExtractionInSandbox({
        engine: 'google',
        url: 'https://www.google.co.jp/sorry/index?continue=https://www.google.co.jp/search?q=test',
        title: 'Sorry',
        bodyText: 'Please verify to continue'
    });
    assert.equal(googleJpSorry.blocked, true);
    assert.equal(googleJpSorry.blockReason, 'google_sorry_page');

    const googleHkSorry = await runExtractionInSandbox({
        engine: 'google',
        url: 'https://www.google.com.hk/sorry/index?continue=https://www.google.com.hk/search?q=test',
        title: 'Sorry',
        bodyText: 'Please verify to continue'
    });
    assert.equal(googleHkSorry.blocked, true);
    assert.equal(googleHkSorry.blockReason, 'google_sorry_page');

    const nonGoogleSorry = await runExtractionInSandbox({
        engine: 'bing_global',
        url: 'https://docs.google.example.com/sorry/not-a-google-host',
        title: 'Example Docs',
        bodyText: 'Normal documentation page content',
        containers: [
            makeResultNode('li.b_algo', {
                title: 'Example Result',
                href: 'https://example.org/doc',
                snippet: 'Normal snippet',
                cite: 'https://example.org'
            })
        ]
    });
    assert.equal(nonGoogleSorry.blocked, false);
    assert.equal(nonGoogleSorry.blockReason, null);

    const evilGoogleSorry = await runExtractionInSandbox({
        engine: 'bing_global',
        url: 'https://evilgoogle.com/sorry/page',
        title: 'Evil Docs',
        bodyText: 'Normal content'
    });
    assert.equal(evilGoogleSorry.blocked, false);
    assert.equal(evilGoogleSorry.blockReason, null);
});

test('正常 Bing 搜索页即使包含页眉“跳至内容 / Rewards”也不得误报 blocked', async () => {
    const extracted = await runExtractionInSandbox({
        engine: 'bing_cn',
        url: 'https://www.bing.com/search?q=Node.js+WebSocket&mkt=zh-CN',
        title: 'Node.js WebSocket - 搜索',
        bodyText: '跳至内容 Microsoft Rewards 全部 图片 视频 One last step song lyrics Node.js 官网',
        containers: [
            makeResultNode('li.b_algo', {
                title: 'Node.js — 在任何地方运行 JavaScript',
                href: 'https://nodejs.org/zh-cn',
                snippet: 'Node.js is a free, open-source JavaScript runtime.',
                cite: 'https://nodejs.org › zh-cn'
            })
        ]
    });
    assert.equal(extracted.blocked, false);
    assert.equal(extracted.blockReason, null);
    assert.equal(extracted.resultCount, 1);
    assert.equal(extracted.results[0].url, 'https://nodejs.org/zh-cn');
});

test('formatSearchMarkdown 在 blocked=true 且零结果时优先输出明确风控警示而非模糊空结果文案', () => {
    const payload = buildPayload(
        { query: 'Node.js WebSocket', requestedEngine: 'google', market: null, maxResults: 3 },
        'https://www.google.com/search?q=Node.js+WebSocket',
        {
            effectiveUrl: 'https://www.google.com/sorry/index?q=test',
            pageTitle: 'Sorry',
            blocked: true,
            blockReason: 'google_sorry_page',
            results: []
        }
    );

    const md = formatSearchMarkdown(payload);
    assert.match(md, /- 状态: 已触发搜索引擎验证或访问风控拦截 \(google_sorry_page\)/);
    assert.match(md, /> \[!WARNING\]/);
    assert.match(md, /搜索引擎返回了人机验证或访问限制页面（命中规则: google_sorry_page）/);
    assert.doesNotMatch(md, /可能是页面结构变化、结果仍在渲染/);
});

test('formatSearchMarkdown 在非风控零结果时保留原有空结果说明', () => {
    const payload = buildPayload(
        { query: 'obscure-token-xyz', requestedEngine: 'bing_global', market: null, maxResults: 3 },
        'https://www.bing.com/search?q=obscure-token-xyz',
        {
            effectiveUrl: 'https://www.bing.com/search?q=obscure-token-xyz',
            pageTitle: 'Bing',
            blocked: false,
            blockReason: null,
            results: []
        }
    );

    const md = formatSearchMarkdown(payload);
    assert.doesNotMatch(md, /> \[!WARNING\]/);
    assert.match(md, /未提取到自然搜索结果。可能是页面结构变化、结果仍在渲染，或搜索引擎返回了验证页面。/);
});