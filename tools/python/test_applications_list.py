import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import applications_list  # noqa: E402


class TestApplicationsList(unittest.TestCase):
    def test_filters_and_renders_with_dir(self):
        with tempfile.TemporaryDirectory() as tmp:
            d = Path(tmp)
            (d / "a.yaml").write_text(
                "job_id: job-1\ncompany: Stripe\ntitle: Staff iOS\nstatus: submitted\napplicant: blake\n"
            )
            (d / "b.yml").write_text(
                "job_id: 999\ncompany: Grab\ntitle: Lead QA\nstatus: paused\napplicant: alex\n"
            )
            recs = applications_list.load_records(applications_list.yaml_files(d))
            self.assertEqual(len(recs), 2)
            self.assertEqual(
                len(applications_list.filter_records(recs, status="submitted")), 1
            )
            self.assertEqual(
                len(applications_list.filter_records(recs, applicant="alex")), 1
            )
            table = applications_list.render_table(recs)
            self.assertIn("Stripe", table)
            self.assertIn("Total: 2 records", table)


if __name__ == "__main__":
    unittest.main()
