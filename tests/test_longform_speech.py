"""声音类型保真：原文不变也不能把自白变成开口对白。"""
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from app import longform_restory, longform_speech


class SpeechTest(unittest.TestCase):
    def test_chinese_and_tagged_speech_keep_three_types(self):
        for text in ('小月「你来了。」\n小月（自白）「原来你记得。」\n旁白「夜色渐深。」',
                     'X says: <d>[Chinese]你来了。</d>\nX inner monologue: <d>原来你记得。</d>\n'
                     'Narrator says in an off-screen voiceover: <d>夜色渐深。</d>'):
            self.assertEqual([r['kind'] for r in longform_speech.entries(text)],
                             ['dialogue', 'monologue', 'narration'])

    def test_colon_and_parenthetical_annotation(self):
        rows = longform_speech.entries('小月：你来了。\n小月（自白）：原来你记得。\n旁白：夜色渐深。')
        self.assertEqual([r['kind'] for r in rows], ['dialogue', 'monologue', 'narration'])
        rows = longform_speech.entries('旁白：夜色渐深。\n小月「你来了。」\n小月（自白）：原来你记得。')
        self.assertEqual([r['kind'] for r in rows], ['narration', 'dialogue', 'monologue'])

    def test_correct_subtitle_cannot_mask_wrong_open_mouth_prompt(self):
        original = '小月（自白）「原来你记得。」'
        result = longform_restory.check_fidelity(original, [{
            'dialogue': original, 'prompt': '小月开口说「原来你记得。」'}])
        self.assertFalse(result['ok'])
        self.assertEqual(result['changed_speech_types'][0]['kind'], 'monologue')
        self.assertIn('声音类型被改', longform_restory._feedback(result))

    def test_narration_cannot_become_self_monologue(self):
        self.assertTrue(longform_speech.type_changes('旁白「夜色渐深。」', [
            {'prompt': '小月（自白）「夜色渐深。」'}]))

    def test_types_preserved_and_no_speech_instructions(self):
        original = '小月「你来了。」\n小月（自白）「原来你记得。」\n旁白「夜色渐深。」'
        self.assertTrue(longform_restory.check_fidelity(original, [{'prompt': original, 'dialogue': original}])['ok'])
        self.assertEqual(longform_speech.entries('画面：一片夜色。\n运镜：缓慢推近。'), [])

    def test_tagged_voices_also_in_fidelity_inventory(self):
        original = 'X inner monologue: <d>[Chinese]原来你记得。</d>'
        self.assertIn('原来你记得。', [r['line'] for r in longform_restory.core_dialogue(original)])
        self.assertTrue(longform_speech.type_changes(original, [{'prompt': 'X says: <d>原来你记得。</d>'}]))
        self.assertEqual([r['line'] for r in longform_restory.core_dialogue(original)], ['原来你记得。'])

    def test_same_words_in_dialogue_and_inner_voice_are_not_collapsed(self):
        original = '小月「你来了。」\n小月（自白）「你来了。」'
        self.assertEqual([r['kind'] for r in longform_restory.core_dialogue(original)], ['dialogue', 'monologue'])
        self.assertEqual(longform_speech.type_changes(original, [{'prompt': original}]), [])
        self.assertTrue(longform_speech.type_changes(original, [{'prompt': '小月「你来了。」'}]))

    def test_assist_and_continuity_keep_voice_types(self):
        from app import longform_continuity, longform_prompt
        for rule in (longform_continuity.CONDITION, longform_prompt._ask('小月（自白）：你好。', 2)):
            self.assertIn('自白', rule)
            self.assertIn('不张嘴', rule)
            self.assertIn('旁白', rule)


if __name__ == '__main__':
    unittest.main()
