//go:build !windows

package main

import (
	"errors"
	"os/exec"
	"syscall"
)

func hideWindow(cmd *exec.Cmd) {}

func isAddrInUse(err error) bool { return errors.Is(err, syscall.EADDRINUSE) }
