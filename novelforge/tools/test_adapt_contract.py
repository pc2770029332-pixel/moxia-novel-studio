"""改编接力回归：HTTP应用→实际五环请求→核对→修订→审稿。"""
import asyncio
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

TEMP = tempfile.TemporaryDirectory(prefix='nf-contract-tests-')
os.environ['NOVELFORGE_HOME'] = TEMP.name
sys.path.insert(0, os.environ.get('NOVELFORGE_TEST_CODE') or str(Path(__file__).resolve().parent.parent))
from fastapi.testclient import TestClient
from src import main
from src.creation import adapt, material, adapt_contract

PLAN = {'title':'新书', 'opinions':'林易不欠债。每周一00:00刷新，白色80%。',
        'changes':[{'kind':'情节','from':'原主只剩11.5元倒欠一千','to':'取消债务动机，改为交作业', 'impact':'第一章因熬夜打游戏而迟交作业'}],
        'new_setting':'## 一、故事内核\n林易不欠债。\n## 二、主要人物\n宋眠是邻居。\n## 三、世界观\n每周一00:00刷新，白色80%。',
        'new_structure':'## 四、主线结构\n第一章交作业。\n## 五、核心冲突\n游戏和学习\n## 六、情绪供给清单\n邻居互怼',
        'chapters':6, 'words_per_chapter':2250}
GOOD = '林易不欠债。宋眠是邻居。每周一00:00刷新，白色80%。第一章因熬夜打游戏而迟交作业。'


class Model:
    def __init__(self, bad=False, malformed=False):
        self.calls = {}; self.bad=bad; self.malformed=malformed; self.audits=0
    async def chat_stream(self,cfg,messages,role='',**kw):
        text='\n'.join(m['content'] for m in messages)
        self.calls.setdefault(role,[]).append(text)
        if role=='adapt_repair':
            yield json.dumps({'replacements':[{'heading':'一、世界观总览','content':'## 一、世界观总览\n'+GOOD}]},ensure_ascii=False)
            return
        if role=='adapt_audit':
            self.audits += 1
            if self.malformed:
                yield '{"checks":[]}'
            else:
                violation=self.bad and self.audits==1
                yield json.dumps({'checks':[
                    {'id':'AUTHOR','status':'violation' if violation else 'ok','evidence':'林易不欠债。','reason':'取消债务，改交作业' if violation else ''},
                    {'id':'A01','status':'violation' if violation else 'ok','evidence':'第一章因熬夜打游戏而迟交作业。','reason':'原书债务复活' if violation else ''}]},ensure_ascii=False)
        elif role=='chapter_outline': yield '## 第1章 作业\n'+GOOD
        elif role=='continuity': yield '本章交作业。'
        elif role=='background' and self.bad and len(self.calls[role])==1:
            yield '## 一、世界观总览\n林易只剩11.5元，倒欠一千。'
        elif role=='background': yield '## 一、世界观总览\n'+GOOD
        else: yield GOOD
    async def chat(self,cfg,messages,**kw):
        self.calls.setdefault(kw.get('role',''),[]).append('\n'.join(m['content'] for m in messages))
        return '{"verdict":"ok","findings":[]}'


class ContractTests(unittest.TestCase):
    def setUp(self):
        self.client=TestClient(main.app); self.client.__enter__()
        self.addCleanup(self.client.__exit__,None,None,None)
        wid=self.client.post('/api/prepare',json={'input':{'title':'接力测试','machine_review':False}}).json()['workflow_id']
        self.wf=main._workflows[wid]; self.wid=wid
        for key in ('setting','cast','structure'): material.replace_block(self.wf.output_dir,key,'旧书')
        # 保留原始细纲，验证改编时不会再次按原书同章号硬接。
        material.replace_block(self.wf.output_dir,'outline','原书第一章')
        (material.material_dir(self.wf.output_dir)/'outline.json').write_text(json.dumps([{'no':1,'conflict':'只剩11.5元倒欠一千'}]))
        adapt.save_plan(self.wf.output_dir,dict(PLAN))
        response=self.client.post(f'/api/workflows/{wid}/adapt/apply',json={})
        self.assertEqual(response.status_code,200,response.text)
        self.assertEqual(response.json()['contract']['changes'],1)

    def test_http_apply_then_real_stage_messages(self):
        model=Model(); self.wf.llm=model
        async def run():
            await self.wf.step_background()
            await self.wf.step_volume_plan()
            await self.wf.step_chapter_outline()
            await self.wf.step_chapter(1)
            await self.wf._review_angle('一致性',1,'细纲',GOOD)
        asyncio.run(run())
        for role in ['background','outline','chapter_outline','writer','polisher','reviewer']:
            prompt=model.calls[role][0]
            self.assertIn(PLAN['opinions'],prompt,role)
            self.assertIn('取消债务动机，改为交作业',prompt,role)
            self.assertIn('第一章因熬夜打游戏而迟交作业',prompt,role)
            self.assertIn('宋眠是邻居',prompt,role)
            self.assertNotIn('软骨架照搬',prompt,role)
        self.assertNotIn('11.5',model.calls['chapter_outline'][0])
        self.assertIn('重新编排',model.calls['chapter_outline'][0])
        for stage in ['background','outline','chapter_outline','polisher']:
            report=json.loads((self.wf.output_dir/f'receipts/adaptation-{stage}-001.json').read_text())
            self.assertTrue(report['passed'])

    def test_missed_change_repairs_once_then_reaudits(self):
        model=Model(bad=True); self.wf.llm=model
        asyncio.run(self.wf.step_background())
        self.assertIn('不欠债',self.wf.background)
        self.assertNotIn('倒欠一千',self.wf.background)
        self.assertEqual(model.audits,2)
        self.assertIn('原书债务复活',model.calls['adapt_repair'][0])

    def test_failed_audit_does_not_archive(self):
        self.wf.llm=Model(malformed=True)
        with self.assertRaisesRegex(RuntimeError,'改编核对尚未完成'):
            asyncio.run(self.wf.step_background())
        self.assertFalse((self.wf.output_dir/'bible.md').exists())
        self.assertIn('不欠债',(self.wf.output_dir/'partial/background.md').read_text())

    def test_inexact_evidence_does_not_hide_real_violations(self):
        report=adapt_contract.validate_audit(json.dumps({'checks':[
            {'id':'AUTHOR','status':'ok','evidence':'虚构引文'},
            {'id':'A01','status':'violation','reason':'时间线冲突'}]}),PLAN,GOOD)
        self.assertFalse(report['passed'])
        self.assertEqual(report['citation_issues'],['AUTHOR'])
        self.assertFalse(report['checks'][0]['evidence_verified'])

    def test_cross_book_isolation(self):
        other=self.client.post('/api/prepare',json={'input':{'title':'无关书'}}).json()['workflow_id']
        self.assertEqual(main._workflows[other]._adaptation_context('writer'),'')

    def test_two_unrelated_adapted_books_keep_distinct_contracts(self):
        other_id=self.client.post('/api/prepare',json={'input':{'title':'海岛悬疑'}}).json()['workflow_id']
        other=main._workflows[other_id]
        alternate={
            'applied':True,
            'opinions':'故事发生在雾港。女主沈知遥经营灯塔，不添加超自然能力。',
            'changes':[{'kind':'设定','from':'内陆城市','to':'海岛雾港','impact':'维持现实推理，不安排灵异结局'}],
            'new_setting':'## 一、故事内核\n旧案证人重返雾港。\n## 二、主要人物\n沈知遥守灯塔。\n## 三、世界观\n无超自然能力。',
            'new_structure':'## 四、主线结构\n调查旧案。\n## 五、核心冲突\n证词矛盾。\n## 六、情绪供给清单\n逐步揭谜。',
        }
        for key in ('setting','cast','structure'):
            material.replace_block(other.output_dir,key,'另一部作品素材')
        adapt.save_plan(other.output_dir,alternate)
        first=main._workflows[self.wid]._adaptation_context('writer')
        second=other._adaptation_context('writer')
        self.assertIn('林易不欠债',first)
        self.assertIn('沈知遥',second)
        self.assertNotIn('沈知遥',first)
        self.assertNotIn('林易',second)
        self.assertIn('当前篇幅',first)
        self.assertIn('当前篇幅',second)

    def test_broken_applied_contract_is_not_silently_ignored(self):
        (self.wf.output_dir/'改编/改编方案.json').write_text('{')
        with self.assertRaisesRegex(ValueError,'无法读取'):
            self.wf._adaptation_context('writer')

    def test_incomplete_plan_cannot_be_applied(self):
        adapt.save_plan(self.wf.output_dir,{'new_setting':'半份'})
        self.wf.current_step=''; self.wf.status='pending'
        r=self.client.post(f'/api/workflows/{self.wid}/adapt/apply',json={})
        self.assertEqual(r.status_code,400)

    def test_adopt_mode_cannot_bypass_changes(self):
        self.wf.input.outline_mode='adopt'
        with self.assertRaisesRegex(ValueError,'AI改写'):
            asyncio.run(self.wf.step_chapter_outline())

    def test_fixed_author_names_are_extracted_exactly(self):
        source={**PLAN,'opinions':PLAN['opinions']+' 故事发生在“涧川市”。另有涧川汽车工程学院、涧川医学院、涧川师范学院作为本地高校背景。'}
        names=adapt_contract.fixed_names(source)
        self.assertIn('涧川市',names)
        self.assertIn('涧川汽车工程学院',names)
        self.assertIn('涧川医学院',names)
        self.assertIn('涧川师范学院',names)

    def test_impacts_are_follow_up_notes_not_stage_checklist(self):
        plan={**PLAN,'applied':True,'opinions':PLAN['opinions']+' 故事发生在“涧川市”。另有涧川汽车工程学院、涧川医学院、涧川师范学院作为本地高校背景。'}
        adapt.save_plan(self.wf.output_dir,plan)
        block=adapt_contract.block(self.wf.output_dir,'outline',{})
        self.assertIn('不是当前环节必须展开',block)
        self.assertIn('不编排全书每一周全部三个词条',block)
        self.assertIn('涧川医学院',block)

    def test_partial_repair_preserves_untouched_sections(self):
        source='## 第一节\n原有内容甲\n\n## 第二节\n原有内容乙\n'
        patch=json.dumps({'replacements':[{'heading':'第一节','content':'## 第一节\n修订内容甲'}]})
        repaired=adapt_contract.replace_sections(source,patch)
        self.assertIn('修订内容甲',repaired)
        self.assertIn('## 第二节\n原有内容乙',repaired)
        self.assertNotIn('原有内容甲',repaired)

    def test_partial_repair_rejects_unknown_heading(self):
        with self.assertRaisesRegex(ValueError,'必须唯一存在'):
            adapt_contract.replace_sections('## 第一节\n原文\n',json.dumps({'replacements':[{'heading':'不存在','content':'## 不存在\n新文'}]}))


if __name__=='__main__': unittest.main()
