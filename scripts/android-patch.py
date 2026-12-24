#!/usr/bin/env python3
"""Patches the generated Capacitor Android project: version numbers and release signing."""
import os, pathlib, re

root = pathlib.Path("android/app")
gradle = root / "build.gradle"
text = gradle.read_text()

version_code = int(os.environ["VERSION_CODE"])
version_name = os.environ["VERSION_NAME"]

text = re.sub(r"versionCode\s+\d+", f"versionCode {version_code}", text)
text = re.sub(r'versionName\s+"[^"]*"', f'versionName "{version_name}"', text)

if "signingConfigs" not in text:
    text += """

android {
    signingConfigs {
        release {
            storeFile file(System.getenv("KS_FILE"))
            storePassword System.getenv("KS_PASS")
            keyAlias System.getenv("KS_ALIAS")
            keyPassword System.getenv("KS_PASS")
        }
    }
    buildTypes {
        release {
            signingConfig signingConfigs.release
        }
    }
}
"""
gradle.write_text(text)

manifest = root / "src/main/AndroidManifest.xml"
m = manifest.read_text()
if "android:usesCleartextTraffic" not in m:
    m = m.replace("<application", '<application\n        android:usesCleartextTraffic="false"', 1)
manifest.write_text(m)
print("patched", version_code, version_name)
