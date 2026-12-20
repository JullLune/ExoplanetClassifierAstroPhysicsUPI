# Exoplanet Classifier

**Physics & Machine Learning Research Workbench**  
Final Project — Algoritma dan Pemrograman  

Aplikasi riset sederhana untuk menganalisis kandidat eksoplanet berbasis data NASA TESS Objects of Interest (TOI), pemeriksaan fisika transit, dan klasifikasi Random Forest.

## Demo terbaru

[Buka Exoplanet Classifier v2](https://exoplanet-classifier-rajwa-tess.rajwa-friend-9904.chatgpt.site/) untuk mencoba pencarian nama bintang/TIC, simulasi transit, dan penjelasan keputusan Random Forest. Coba **TOI-700.02 → Run classification → Trace a tree**. Hasilnya adalah penyaringan awal, bukan konfirmasi resmi planet.

**Kode di repo ini** adalah rilis web Flask sebelumnya. Petunjuk menjalankan dan tes di bawah berlaku untuk kode di repo ini, bukan untuk demo v2.

## Isi repositori

```text
ExoplanetClassifier/
├── app.py                    # Flask backend, API, physics + ML pipeline
├── templates/
│   └── index.html            # Struktur halaman utama
├── static/
│   ├── css/app.css           # Seluruh styling archival paper field-notes
│   └── js/app.js             # Interaksi UI, visualisasi, dan pemanggilan API
├── tests/test_smoke.py       # Tes dasar route dan static assets
├── requirements.txt
├── .python-version
├── vercel.json               # Konfigurasi deploy Vercel
├── run_local.bat             # Jalankan mode web lokal di Windows
└── run_local.sh              # Jalankan mode web lokal di macOS/Linux
```

Tidak ada source desktop PySide6, file EXE, PyInstaller, atau launcher desktop dalam repositori web ini.

## Fitur utama

- Data kandidat TOI dan katalog pembanding NASA Exoplanet Archive.
- Pemeriksaan fisika transit: kedalaman transit dan rasio radius planet/bintang.
- Data cleaning, pemetaan label, serta 11 fitur dasar + 4 fitur turunan.
- Random Forest 400 pohon dengan imputasi median dan cross-validation.
- Evaluasi model, confusion matrix, feature importance, dan clustering diagnostik.
- Input kandidat lewat TIC, parameter manual, atau CSV batch.
- Visualisasi hasil dan 3D planet/transit.
- History, report, share link, dataset preview, dan dataset export.

## Jalankan lokal

Python 3.12 direkomendasikan.

### Windows

```bat
run_local.bat
```

### macOS / Linux

```bash
chmod +x run_local.sh
./run_local.sh
```

Atau jalankan manual:

```bash
python -m venv .venv
# Windows: .venv\\Scripts\\activate
# macOS/Linux: source .venv/bin/activate
python -m pip install -r requirements.txt
python app.py
```

Aplikasi lokal biasanya tersedia di `http://127.0.0.1:5000`.

## Deploy ke Vercel

Repositori ini memakai Flask WSGI dan dikenali oleh Vercel melalui instance `app` pada root `app.py`. `vercel.json` mengatur Python Function, memasukkan folder template/static ke dalam bundle, serta menetapkan durasi maksimum function hingga 300 detik.

1. Login ke [Vercel](https://vercel.com/).
2. Pilih **Add New → Project**.
3. Import repository GitHub ini.
4. **Framework Preset:** Other (atau biarkan deteksi Flask bila sudah muncul).
5. **Root Directory:** `./`.
6. **Build Command:** kosongkan / biarkan default.
7. **Output Directory:** kosongkan / biarkan default.
8. Deploy.

Vercel akan memasang paket dari `requirements.txt` dan menjalankan Flask `app.py` sebagai Python Function. Lihat juga dokumentasi resmi [Deploy a Flask app on Vercel](https://vercel.com/kb/guide/ship-a-flask-app-on-vercel).

## Catatan penting untuk deployment Vercel

Aplikasi ini awalnya dirancang sebagai aplikasi riset lokal/satu pengguna dengan penyimpanan file. Vercel Functions berjalan sebagai serverless function:

- Filesystem deployment bersifat read-only; aplikasi diarahkan menyimpan snapshot/model/history/report ke `/tmp/exoplanet-classifier` ketika mendeteksi Vercel.
- `/tmp` hanya writable scratch space per instance, bukan penyimpanan permanen. File dapat hilang saat instance berhenti dan tidak dibagikan ke instance lain.
- Status proses, objek DataFrame, model terlatih, dan progress tracker berada di memori proses. Pada serverless scaling/cold start, state tersebut tidak dijamin tetap tersedia.
- Karena itu deployment Vercel ini cocok untuk build, preview, dan demo dengan penggunaan terbatas; history, model, share data, dan snapshot tidak boleh dianggap durable.
- Refresh NASA + training merupakan operasi berat dan dibatasi durasi function. Periksa batas durasi untuk konfigurasi dan paket yang digunakan. Jika refresh melampaui batas, request akan berakhir timeout.
- Batas body request Vercel lebih kecil daripada batas lokal; mode Vercel membatasi upload Flask menjadi 4 MiB.

**Untuk pemakaian publik/produksi yang harus menyimpan model, riwayat, progress, dan hasil secara andal**, gunakan backend Flask pada layanan persistent (mis. VM/container dengan disk atau database/object storage permanen) dan Vercel untuk frontend. Aplikasi ini belum menggunakan database eksternal atau Vercel Blob secara otomatis.

## Struktur proses ilmiah

1. **Perumusan fisika:** geometri transit dan kedalaman transit.
2. **Algoritma:** retrieval → cleaning → feature engineering → imputation → Random Forest → evaluasi → interpretasi.
3. **Implementasi Python:** Flask, NumPy, Pandas, Requests, Scikit-learn, dan Joblib.
4. **Pemrosesan data:** NASA TOI, deduplikasi, validasi parameter, label mapping, dan fitur turunan.
5. **Visualisasi:** statistik dataset, evaluasi model, feature importance, grafik transit, dan 3D preview.
6. **GUI:** halaman web responsif dengan input TIC/manual/CSV.
7. **Machine Learning:** Random Forest dan cross-validation; clustering hanya sebagai diagnosis kemiripan.
8. **Interpretasi:** prediksi planet-like, false-positive-like, atau perlu ditinjau; bukan konfirmasi planet resmi.

## Tim pengembang

- Rajwa Rifa Rabbani
- Varisha Nashwa Shafriella
- Husna Nadiatul Huda
- Fikri Maulana Habsy

## Batasan ilmiah

- Model mengklasifikasikan objek yang sudah tercatat sebagai TESS Objects of Interest, bukan menelusuri seluruh raw TESS light curves.
- Hasil model adalah screening/research result, bukan konfirmasi resmi planet.
- Probabilitas Random Forest merupakan estimasi frekuensi voting ensemble, bukan posterior Bayesian terkalibrasi.
- Pemeriksaan transit memakai pendekatan geometri sederhana dan tidak sepenuhnya memodelkan limb darkening, grazing geometry, stellar dilution, serta ketidakpastian terkolerasi.
- Visualisasi 3D adalah ilustrasi/simulasi, bukan foto observasi.

## Tes dasar

Setelah dependensi terpasang:

```bash
python -m unittest discover -s tests -v
```

Tes ini memeriksa homepage, aset CSS/JS, dan endpoint status. Untuk pengujian integrasi penuh, lakukan refresh NASA, training, prediksi manual, CSV batch, download report, serta cek batasan serverless sebelum penggunaan publik.