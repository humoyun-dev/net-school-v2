-- E03: saqlangan faylga ishora qiluvchi qatorlar: saqlash kaliti (fayllar ildiziga nisbatan), hajm, SHA-256, holat.
-- Faqat o‘qiydi. Fayl nomi (name, file_name) hech qachon olinmaydi. data-check.sh manba bazasida psql stdin orqali yuritadi.
-- Holat: required — fayl shart; deleting — navbatda o‘chiriladi (manbada bor bo‘lsa ko‘chishi shart); pending — baytlar hali kelmagan.
SELECT 'files/' || id, size, sha256, CASE status WHEN 'ready' THEN 'required' ELSE 'pending' END FROM lesson_files
UNION ALL
SELECT 'recordings/' || id, size, sha256,
       CASE status WHEN 'ready' THEN 'required' WHEN 'deleting' THEN 'deleting' ELSE 'pending' END
  FROM lesson_recordings
UNION ALL
-- Olib tashlangan (retired) paketlar ham: retire faylni o‘chirmaydi. Fayl nomi qoidasi: hub-go/software/catalog.go PackageFile.
SELECT 'packages/' || sha256 || '.' || CASE WHEN format IN ('deb', 'rpm', 'pkg') THEN format ELSE 'msi' END,
       size, sha256, 'required'
  FROM software_packages
UNION ALL
-- Oboi rasmi: ishora policy_versions hujjatida, fayl FILES_DIR/wallpapers ichida. Versiyalar o‘chmaydi, rasm ham.
SELECT 'files/wallpapers/' || (w ->> 'sha256') ||
       CASE w ->> 'contentType' WHEN 'image/png' THEN '.png' WHEN 'image/jpeg' THEN '.jpg' ELSE '' END,
       (w ->> 'size')::bigint, w ->> 'sha256', 'required'
  FROM (SELECT document #> '{os,wallpaperImage}' AS w FROM policy_versions) p
 WHERE jsonb_typeof(w) = 'object';
