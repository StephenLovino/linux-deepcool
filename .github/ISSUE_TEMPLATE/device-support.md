---
name: Device support
about: Your DeepCool device isn't detected, or the display behaves oddly
title: "[device]: "
labels: device
assignees: ''
---

**Device** (e.g. AK500S-DIGITAL):

**Output of `lsusb -d 3633:`**
```

```

**Output of `ls -l /dev/hidraw*`** (and which one is the DeepCool device —
`grep . /sys/class/hidraw/*/device/uevent | grep 3633`)
```

```

**What the UI shows / what the physical display does:**

**DeepCool app version you own (for `deepcool-get-renderer`):**
