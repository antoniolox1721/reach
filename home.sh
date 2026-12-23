# CI only: does a stand-in home folder alone explain the ad hoc signature?
try() { # label, home
  export HOME=$2; k=$1.keychain-db; d=$(mktemp -d); cd $d; k=$d/$k; echo "== $1"
  printf '[req]\ndistinguished_name=dn\nx509_extensions=ext\nprompt=no\n[dn]\nCN=Reach Local Signing\n[ext]\nbasicConstraints=critical,CA:false\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=critical,codeSigning\n' > c.cnf
  openssl req -x509 -newkey rsa:2048 -nodes -keyout k.pem -out c.pem -days 9 -config c.cnf 2>/dev/null; openssl pkcs12 -export -inkey k.pem -in c.pem -out id.p12 -passout pass:reach
  security create-keychain -p '' $k; security set-keychain-settings $k; security unlock-keychain -p '' $k; security import id.p12 -k $k -P reach -T /usr/bin/codesign
  security set-key-partition-list -S apple-tool:,apple: -s -k '' $k > /dev/null
  security list-keychains -d user > l; echo "list $? $(cat l)"
  security list-keychains -d user -s $(tr -d '" ' < l) $k; echo "set $?"; security list-keychains -d user
  cp /bin/ls x; codesign --force --sign 'Reach Local Signing' x; echo "sign $?"
  security list-keychains -d user -s $(tr -d '" ' < l); echo "restore $?"
}
f=$(mktemp -d); g=$(mktemp -d); mkdir -p $f/Library $g/Library/Preferences
(try real "$HOME"); (try fake "$f"); (try fake_with_prefs "$g")
