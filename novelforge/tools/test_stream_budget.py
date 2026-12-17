"""真实 HTTP 请求装配回归：截断、断流、524、参数协商。不联网。"""
import asyncio
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, patch

TEMP = tempfile.TemporaryDirectory(prefix='nf-budget-tests-')
os.environ['NOVELFORGE_HOME'] = TEMP.name
sys.path.insert(0, os.environ.get('NOVELFORGE_TEST_CODE') or str(Path(__file__).resolve().parent.parent))
import httpx
from src.llm_client import LLMClient, LLMConfig, LLMError, _describe_http_error
from src.creation.engine import NovelInput, NovelWorkflow


def response(text='', finish='stop', done=True):
    frames = [json.dumps({'choices': [{'delta': {'content': text}, 'finish_reason': finish}]}, ensure_ascii=False)]
    if done:
        frames.append('[DONE]')
    return httpx.Response(200, headers={'content-type': 'text/event-stream'},
                          content=''.join('data: ' + f + '\n\n' for f in frames).encode())


class StreamTests(unittest.IsolatedAsyncioTestCase):
    async def request(self, replies, *, json_mode=False, cfg=None):
        calls = []
        def handler(req):
            calls.append(json.loads(req.content))
            reply = replies.pop(0)
            if isinstance(reply, Exception):
                raise reply
            return reply
        client = LLMClient()
        transport = httpx.AsyncClient(transport=httpx.MockTransport(handler))
        client._httpx_client = AsyncMock(return_value=transport)
        client._record = AsyncMock()
        self.addAsyncCleanup(transport.aclose)
        cfg = cfg or LLMConfig(api_key='test', base_url='https://example.test/v1', model='gpt-6.1-sol', max_tokens=119965, retries=2)
        self.last_calls = calls
        chunks = []
        recovery = AsyncMock()
        with patch('src.llm_client.asyncio.sleep', new=AsyncMock()):
            async for part in client.chat_stream(cfg, [{'role': 'user', 'content': '写故事'}], role='outline', json_mode=json_mode, on_recovery=recovery):
                chunks.append(part)
        return ''.join(chunks), calls, recovery

    async def test_auto_budget_and_low_reasoning(self):
        text, calls, _ = await self.request([response('完成')])
        self.assertEqual(text, '完成')
        self.assertLess(calls[0]['max_tokens'], 20000)
        self.assertEqual(calls[0]['reasoning_effort'], 'low')
        self.assertTrue(calls[0]['stream'])

    async def test_length_preserves_last_frame_and_continues(self):
        prefix = '林易走到教室门口，交出了作业。'
        text, calls, recovery = await self.request([response(prefix, 'length'), response(prefix + '班长点头。')])
        self.assertEqual(text, prefix + '班长点头。')
        self.assertIn(prefix, calls[1]['messages'][-2]['content'])
        self.assertGreater(calls[1]['max_tokens'], calls[0]['max_tokens'])
        self.assertEqual(recovery.await_count, 1)

    async def test_json_truncation_restarts_without_concatenation(self):
        text, calls, _ = await self.request([response('{"checks":', 'length'), response('{"checks":[] }')], json_mode=True)
        self.assertEqual(json.loads(text), {'checks': []})
        self.assertEqual(calls[1]['messages'], calls[0]['messages'])

    async def test_disconnect_without_finish_does_not_pass_as_complete(self):
        text, calls, _ = await self.request([response('已写出的内容。', None, False), response('继续完成。')])
        self.assertEqual(text, '已写出的内容。继续完成。')
        self.assertEqual(len(calls), 2)

    async def test_524_is_timeout_and_budget_reduces(self):
        error = httpx.Response(524, headers={'content-type': 'text/html', 'server': 'cloudflare'}, text='<title>timeout</title>')
        text, calls, _ = await self.request([error, response('完成')])
        self.assertEqual(text, '完成')
        self.assertLess(calls[1]['max_tokens'], calls[0]['max_tokens'])
        diagnosis = _describe_http_error(524, {'server': 'cloudflare', 'content-type': 'text/html'}, '<html>')
        self.assertIn('超时', diagnosis)
        self.assertNotIn('防护拦截', diagnosis)

    async def test_repeated_524_is_bounded_to_two_attempts(self):
        error = httpx.Response(524, headers={'content-type': 'text/html', 'server': 'cloudflare'}, text='<title>timeout</title>')
        with self.assertRaisesRegex(LLMError,'连续超时'):
            await self.request([error, error, error])
        # first attempt + one reduced-budget retry; never spend a third 120-second window
        self.assertEqual(len(self.last_calls),2)

    async def test_explicit_limit_is_negotiated(self):
        error = httpx.Response(400, json={'error': {'message': 'max_tokens must be less than or equal to 4096'}})
        _, calls, _ = await self.request([error, response('完成')])
        self.assertEqual(calls[1]['max_tokens'], 4096)

    async def test_unsupported_effort_removed(self):
        error = httpx.Response(400, json={'error': {'message': 'Unsupported parameter: reasoning_effort'}})
        _, calls, _ = await self.request([error, response('完成')])
        self.assertNotIn('reasoning_effort', calls[1])

    async def test_manual_budget_respected(self):
        cfg = LLMConfig(api_key='test', model='custom', max_tokens=3072, auto_tokens=False)
        _, calls, _ = await self.request([response('完成')], cfg=cfg)
        self.assertEqual(calls[0]['max_tokens'], 3072)
        self.assertNotIn('reasoning_effort', calls[0])

    async def test_json_instead_of_sse(self):
        reply = httpx.Response(200, json={'choices': [{'message': {'content': '完成'}, 'finish_reason': 'stop'}]})
        text, _, _ = await self.request([reply])
        self.assertEqual(text, '完成')

    async def test_recovery_bounded(self):
        with self.assertRaisesRegex(LLMError, '三次'):
            await self.request([response('未结束', 'length') for _ in range(4)])

    async def test_chinese_chapter_budget_and_fallback(self):
        with tempfile.TemporaryDirectory() as td:
            wf = NovelWorkflow('test', NovelInput('test', words_per_chapter=20000),
                               {'default': {'max_tokens': 119965, 'fallback': {'base_url': 'https://backup.test'}}}, Path(td))
            cfg = wf._cfg('writer', wf._min_tokens_for_chapter())
            self.assertGreaterEqual(cfg.max_tokens, 40000)
            self.assertEqual(cfg.max_tokens, cfg.fallback.max_tokens)
            self.assertLess(cfg.max_tokens, 119965)


if __name__ == '__main__':
    unittest.main()
