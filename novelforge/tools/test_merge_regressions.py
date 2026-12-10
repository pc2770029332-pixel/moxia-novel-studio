"""合并失败回归，使用临时目录和模拟网关。"""
import asyncio
import json
import re
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, patch

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from src.distill import dedupe
from src.distill.engine import DistillJob


class Model:
    def __init__(self):
        self.calls = []

    async def chat_stream(self, cfg, messages, **kwargs):
        yield await self.chat(cfg, messages, **kwargs)

    async def chat(self, cfg, messages, **kwargs):
        body = messages[-1]['content']
        count = int(re.search(r'本批 (\d+) 条', body).group(1))
        self.calls.append((count, cfg.max_tokens, body))
        rows = []
        for no in range(count):
            block = re.search(r'\[新增 ' + str(no) + r'\][\s\S]*?(?=\[新增 |【任务】)', body).group()
            candidate = re.search(r'\b(c\d+)\.', block)
            rows.append({'id': no, 'candidate': candidate.group(1) if candidate else None})
        return json.dumps({'matches': rows})


class MergeTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.job = DistillJob('test', '测试', '测试正文', 'medium', {
            'distiller': {'max_tokens': 269980, 'retries': 0}}, Path(self.temp.name))
        self.model = Model()
        self.job.llm = self.model
        self.sleep = patch('src.distill.engine.asyncio.sleep', new=AsyncMock())
        self.sleep.start()
        self.addCleanup(self.sleep.stop)

    async def test_same_batch_and_candidate_context(self):
        await self.job._llm_merge([{'characters': [
            {'name': '小泉青奈', 'role': '教师', 'traits': ['严谨'], 'events': ['批改试卷']},
            {'name': '小泉青奈（教师）', 'role': '教师', 'traits': ['负责'], 'events': ['指导学生']},
            {'name': '小泉青奈老师', 'role': '教师', 'traits': ['耐心'], 'events': ['解答问题']},
        ]}])
        self.assertEqual(list(self.job.state.characters), ['小泉青奈'])
        self.assertEqual(len(self.job.state.characters['小泉青奈']['events']), 3)
        self.assertIn('教师', self.model.calls[0][2].split('【候选旧条目】')[1])

    async def test_short_names_are_candidates_only(self):
        index = dedupe.CandidateIndex(['渡边彻', '真奈', '佳奈', '丽奈'])
        picks = index.pick('渡边澈', near_names=True)
        self.assertIn('渡边彻', [p.text for p in picks])
        self.assertEqual(index.pick('渡边澈'), [])
        self.assertLessEqual(len(index.pick('美奈', near_names=True)), 2)
        self.job.state.characters = {'渡边彻': {'name': '渡边彻', 'role': '主角', 'traits': [], 'events': []}}
        self.model.chat = AsyncMock(return_value='{"matches":[{"id":0,"candidate":null}]}')
        await self.job._llm_merge([{'characters': [{'name': '渡边澈', 'role': '另一人'}]}])
        self.assertEqual(len(self.job.state.characters), 2)

    async def test_truncation_splits_and_singleton_gets_reasoning_budget(self):
        original = self.model.chat
        attempts = []
        async def limited(cfg, messages, **kwargs):
            count = int(re.search(r'本批 (\d+) 条', messages[-1]['content']).group(1))
            attempts.append((count, cfg.max_tokens))
            if count > 2 or cfg.max_tokens < 16384:
                raise RuntimeError('输出达到 Token 上限，请调高最大 Token 后重试')
            return await original(cfg, messages, **kwargs)
        self.model.chat = limited
        self.job.state.world = ['地下城位于地表500米']
        await self.job._llm_merge([{'world': [f'地下城位于地表500米，标记{i}' for i in range(8)]}])
        self.assertEqual(len(self.job.state.world), 1)
        self.assertTrue(any(n == 1 and t >= 16384 for n, t in attempts))
        self.assertLessEqual(max(t for _, t in attempts), 32768)

    async def test_cross_item_and_duplicate_ids_cannot_delete_data(self):
        self.job.state.characters = {
            name: {'name': name, 'traits': [], 'events': []}
            for name in ('李云', '李云飞', '王五', '王五老师')}
        for rows in ([{'id': 0, 'candidate': 'c1'}, {'id': 1, 'candidate': None}],
                     [{'id': 0, 'candidate': 'c0'}, {'id': 0, 'candidate': None}]):
            before = json.dumps(self.job.state.to_dict(), ensure_ascii=False)
            with self.assertRaises(ValueError):
                self.job._apply_matches('characters', ['李云飞', '王五老师'],
                    {'c0': '李云', 'c1': '王五'}, rows, allowed={0: {'c0'}, 1: {'c1'}})
            self.assertEqual(before, json.dumps(self.job.state.to_dict(), ensure_ascii=False))

    async def test_failure_does_not_skip_following_groups(self):
        original = self.model.chat
        async def limited(cfg, messages, **kwargs):
            if '坏数据' in messages[-1]['content'].split('【候选旧条目】')[0]:
                raise RuntimeError('输出达到 Token 上限')
            return await original(cfg, messages, **kwargs)
        self.model.chat = limited
        self.job.state.world = ['地下城位于地表500米']
        with patch('src.distill.engine.PLAN_MAX_ITEMS', 2):
            await self.job._llm_merge([{'world': [
                '地下城位于地表500米，坏数据', '地下城位于地表500米，记录甲',
                '地下城位于地表500米，记录乙', '地下城位于地表500米，记录丙']}])
        self.assertEqual(len(self.job.state.world), 2)
        self.assertTrue(any('坏数据' in w for w in self.job.state.world))

    async def test_text_replacement_chain_is_canonical(self):
        self.job.state.world = ['地下城', '地下城在地下', '地下城在地表500米以下']
        self.job._apply_matches('world', self.job.state.world.copy(), {'c0': '地下城', 'c1': '地下城在地下'}, [
            {'id': 0, 'candidate': None}, {'id': 1, 'candidate': 'c0'}, {'id': 2, 'candidate': 'c1'}],
            allowed={0: set(), 1: {'c0'}, 2: {'c1'}})
        self.assertEqual(self.job.state.world, ['地下城在地表500米以下'])


if __name__ == '__main__':
    unittest.main()
