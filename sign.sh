# CI only: why does signing with a local certificate fall back to ad hoc?
for ssl in /usr/bin/openssl "$(command -v openssl)"; do
  d=$(mktemp -d); cd "$d"; k=$d/s.keychain-db; echo "== $ssl $($ssl version)"
  printf '[req]\ndistinguished_name=dn\nx509_extensions=ext\nprompt=no\n[dn]\nCN=Reach Local Signing\n[ext]\nbasicConstraints=critical,CA:false\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=critical,codeSigning\n' > c.cnf
  $ssl req -x509 -newkey rsa:2048 -nodes -keyout k.pem -out c.pem -days 7300 -config c.cnf 2>/dev/null; echo req $?
  $ssl pkcs12 -export -inkey k.pem -in c.pem -out id.p12 -passout pass:reach; echo p12 $?
  security create-keychain -p '' $k; security set-keychain-settings $k; security unlock-keychain -p '' $k
  security import id.p12 -k $k -P reach -T /usr/bin/codesign; echo import $?
  security set-key-partition-list -S apple-tool:,apple: -s -k '' $k >/dev/null; echo partition $?
  security find-identity -p codesigning $k
  for v in 1 2; do
    mkdir -p A$v.app/Contents/MacOS; cp /bin/ls A$v.app/Contents/MacOS/reach; [ $v = 2 ] && cp /bin/cat A$v.app/Contents/MacOS/reach
    printf '<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>com.reach.client</string><key>CFBundleExecutable</key><string>reach</string></dict></plist>' > A$v.app/Contents/Info.plist
    codesign --force --sign 'Reach Local Signing' --keychain $k --identifier com.reach.client A$v.app; echo "sign name $?"
    h=$(openssl x509 -in c.pem -noout -fingerprint -sha1 | sed 's/.*=//;s/://g')
    codesign --force --sign $h --keychain $k --identifier com.reach.client A$v.app; echo "sign hash $?"
    security list-keychains -d user > lk; security list-keychains -d user -s $(tr -d '" ' < lk) $k
    codesign --force --sign $h --identifier com.reach.client A$v.app; echo "sign hash, in search list $?"
    security list-keychains -d user -s $(tr -d '" ' < lk)
    codesign -d -r- A$v.app 2>&1; codesign --verify --strict A$v.app; echo verify $?
  done
done
