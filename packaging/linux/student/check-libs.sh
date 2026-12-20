#!/bin/bash
# Test vositalari qo‘shilmagan toza distributivda nativ fayllarning bog‘lanishi.
set -euo pipefail
cd /opt/netschool-student
for file in NetSchool.Student.Unix createdump *.so; do
  linked=$(ldd "./$file" 2>&1) || { echo "$file: $linked" >&2; exit 1; }
  if [[ $linked == *'not found'* ]]; then echo "$file: $linked" >&2; exit 1; fi
done
echo "O‘rnatilgan apphost, createdump va barcha .so fayllarining ELF bog‘lanishlari topildi."
