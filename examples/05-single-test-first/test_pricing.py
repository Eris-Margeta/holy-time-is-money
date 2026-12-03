"""A suite that is slow as a whole (12 tests x 0.25 s) with one failing test."""
import os
import time
import unittest


def total(prices, discount_percent):
    subtotal = sum(prices)
    if os.environ.get("FIXED"):
        return round(subtotal * (100 - discount_percent) / 100, 2)
    return round(subtotal - discount_percent, 2)  # the bug: percent treated as an amount


class Slow(unittest.TestCase):
    def setUp(self):
        time.sleep(0.25)  # stands in for a database, a browser, a simulator


class TestPricing(Slow):
    def test_discount_is_a_percentage(self):
        self.assertEqual(total([100, 100], 10), 180)


def _add_filler():
    # Eleven more tests that pass: the rest of the suite you do not need to rerun yet.
    for i in range(11):
        def filler(self, i=i):
            self.assertEqual(total([i], 0), i)
        setattr(TestPricing, f"test_filler_{i:02d}", filler)


_add_filler()

if __name__ == "__main__":
    unittest.main()
