//go:build !contract

package main

import "testing"

// Ishlab chiqarish binarida MeshCentral sinov drayveri yo‘q: `hub meshcentral-contract` noma’lum buyruq (2-chiqish kodi).
func TestProductionBinaryHasNoContractMode(t *testing.T) {
	for _, args := range [][]string{{"meshcentral-contract"}, {"anything"}} {
		if handled, code := command(args); handled || code != 2 {
			t.Fatalf("%v: handled=%v code=%d", args, handled, code)
		}
	}
	if handled, _ := command(nil); handled {
		t.Fatal("argumentsiz hub server bo‘lib ishga tushishi kerak")
	}
}
