package main

import (
	"errors"
	"os/exec"
	"syscall"
)

// hideWindow: git / go run by the updater shouldn't flash up a console window.
func hideWindow(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true, CreationFlags: 0x08000000} // CREATE_NO_WINDOW
}

func isAddrInUse(err error) bool {
	var errno syscall.Errno
	return errors.As(err, &errno) && (errno == 10048 || errno == syscall.EADDRINUSE) // WSAEADDRINUSE
}
