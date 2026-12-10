"""后台方案任务的 HTTP 契约，隔离数据，无真实模型请求。"""
import asyncio
import json
import os
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest.mock import patch

TEMP = tempfile.TemporaryDirectory(prefix="nf-adapt-jobs-")
os.environ["NOVELFORGE_HOME"] = TEMP.name
os.environ["NOVELFORGE_LOG"] = str(Path(TEMP.name) / "logs")
sys.path.insert(0, os.environ.get('NOVELFORGE_TEST_CODE') or str(Path(__file__).resolve().parent.parent))
from fastapi.testclient import TestClient
from src import main
from src.creation import adapt, material


class JobTests(unittest.TestCase):
    def setUp(self):
        self.client = TestClient(main.app)
        self.client.__enter__()
        self.addCleanup(self.client.__exit__, None, None, None)
        self.wid = self.client.post('/api/prepare', json={'input': {'title': '后台测试'}}).json()['workflow_id']
        self.wf = main._workflows[self.wid]
        self.route = f'/api/workflows/{self.wid}/adapt'
        for key in adapt.REQUIRED_BLOCKS:
            material.replace_block(self.wf.output_dir, key, '测试素材')

    def wait_status(self, expected):
        for _ in range(200):
            response = self.client.get(self.route).json()
            if response.get('task', {}).get('status') == expected and not response['running']:
                return response
            time.sleep(0.01)
        self.fail(f'没有到达 {expected}，实际 {response}')

    def test_background_detached_and_duplicate_protected(self):
        release = threading.Event()
        calls = []
        async def generate(wf, opinions, chapters, words):
            calls.append(opinions)
            adapt._phase(wf, '第 2/3 步，设计设定与人物')
            await asyncio.to_thread(release.wait, 5)
            plan = {'title': '测试方案', 'opinions': opinions}
            adapt.save_plan(wf.output_dir, plan)
            return plan
        with patch.object(adapt, 'run_adapt', generate):
            try:
                response = self.client.post(self.route, json={'opinions': '换背景', 'background': True})
                self.assertEqual(response.status_code, 202)
                self.assertTrue(self.client.get(self.route).json()['running'])
                self.assertEqual(self.client.post(self.route, json={'opinions': '重复', 'background': True}).status_code, 409)
                self.assertEqual(self.client.post(f'/api/workflows/{self.wid}/start', json={'input': {}}).status_code, 409)
                self.assertEqual(self.client.delete(f'/api/workflows/{self.wid}').status_code, 409)
                # Requests from the original page have all returned. Work is still running.
                release.set()
                done = self.wait_status('done')
                self.assertEqual(done['plan']['title'], '测试方案')
                self.assertEqual(calls, ['换背景'])
                self.assertEqual(adapt.load_job(self.wf.output_dir)['status'], 'done')
            finally:
                release.set()

    def test_errors_persist_across_clients(self):
        async def fail(*args):
            raise RuntimeError('模拟网关故障')
        with patch.object(adapt, 'run_adapt', fail):
            self.assertEqual(self.client.post(self.route, json={'opinions': '换背景', 'background': True}).status_code, 202)
            result = self.wait_status('error')
            self.assertIn('模拟网关故障', result['task']['error'])
            self.assertEqual(adapt.load_job(self.wf.output_dir)['status'], 'error')

    def test_restart_reports_interrupted(self):
        adapt.save_job(self.wf.output_dir, {'status': 'running', 'id': 'old', 'phase': '第 2/3 步'})
        result = self.client.get(self.route).json()
        self.assertFalse(result['running'])
        self.assertEqual(result['task']['status'], 'interrupted')
        self.assertIn('重启', result['task']['error'])

    def test_missing_material_fails_before_scheduling(self):
        material.clear(self.wf.output_dir)
        response = self.client.post(self.route, json={'opinions': '换背景', 'background': True})
        self.assertEqual(response.status_code, 400)
        self.assertFalse(self.client.get(self.route).json()['running'])


if __name__ == '__main__':
    unittest.main()
