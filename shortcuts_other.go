//go:build !windows

package main

import "errors"

// repointShortcuts: only Windows shortcuts can be changed. Elsewhere whatever starts server.py (a service, a script) is
// left as it is, and so is server.py.
func repointShortcuts(exe string) ([]string, error) {
	return nil, errors.New("server.py kept: whatever starts it can't be changed from here; start " + binaryName + " directly, then delete server.py")
}
