import unittest

from app import app


class AppSmokeTests(unittest.TestCase):
    def setUp(self):
        self.client = app.test_client()

    def test_homepage(self):
        response = self.client.get("/")
        self.assertEqual(response.status_code, 200)
        self.assertIn(b"Exoplanet Classifier", response.data)

    def test_static_css(self):
        response = self.client.get("/static/css/app.css")
        self.assertEqual(response.status_code, 200)
        self.assertIn(b"--bg:", response.data)

    def test_static_js(self):
        response = self.client.get("/static/js/app.js")
        self.assertEqual(response.status_code, 200)
        self.assertIn(b"const API", response.data)

    def test_status_api(self):
        response = self.client.get("/api/status")
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.mimetype, "application/json")


if __name__ == "__main__":
    unittest.main()
