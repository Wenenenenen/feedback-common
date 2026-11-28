// 正交层片复原的独立 Go 实现（交叉校验用）。
//
// 算法与 JS 引擎相同：先做直接超限检查，再用自写 Dinic 判可行并取一解，
// 然后用「逐格尝试取反 + BFS 找交替通路」求 P4 字典序最小解，最后用
// 交替图强连通分量给出逐格分类。用于在另一语言里复算同一输入并在样例与
// 随机图上与 index.html 的结果对拍。
//
// 用法：
//
//	go run tools/solver.go samples/orthogonal-density.json
//	go run tools/solver.go --check expected.json samples/orthogonal-density.json
package main

import (
	"encoding/json"
	"fmt"
	"os"
)

type Pair [2]int

type Input struct {
	RowSums     []int  `json:"row_sums"`
	ColumnSums  []int  `json:"column_sums"`
	LockedBlack []Pair `json:"locked_black"`
	LockedWhite []Pair `json:"locked_white"`
}

// ---------------------------------------------------------------- Dinic

type edge struct{ to, rev, cap int }

type dinic struct {
	n int
	g [][]edge
}

func newDinic(n int) *dinic { return &dinic{n: n, g: make([][]edge, n)} }

func (d *dinic) add(u, v, c int) int {
	d.g[u] = append(d.g[u], edge{v, len(d.g[v]), c})
	d.g[v] = append(d.g[v], edge{u, len(d.g[u]) - 1, 0})
	return len(d.g[u]) - 1
}

func (d *dinic) maxflow(s, t int) int {
	flow := 0
	level := make([]int, d.n)
	it := make([]int, d.n)
	for {
		for i := range level {
			level[i] = -1
		}
		level[s] = 0
		q := []int{s}
		for len(q) > 0 {
			u := q[0]
			q = q[1:]
			for _, e := range d.g[u] {
				if e.cap > 0 && level[e.to] < 0 {
					level[e.to] = level[u] + 1
					q = append(q, e.to)
				}
			}
		}
		if level[t] < 0 {
			return flow
		}
		for i := range it {
			it[i] = 0
		}
		var dfs func(u, f int) int
		dfs = func(u, f int) int {
			if u == t {
				return f
			}
			for ; it[u] < len(d.g[u]); it[u]++ {
				e := &d.g[u][it[u]]
				if e.cap > 0 && level[e.to] == level[u]+1 {
					r := dfs(e.to, min(f, e.cap))
					if r > 0 {
						e.cap -= r
						d.g[e.to][e.rev].cap += r
						return r
					}
				}
			}
			return 0
		}
		for {
			f := dfs(s, 1<<30)
			if f == 0 {
				break
			}
			flow += f
		}
	}
}

func min(a, b int) int {
	if a < b {
		return a
	}
	return b
}

// ---------------------------------------------------------------- 求解

type Result struct {
	Feasible bool     `json:"feasible"`
	Phase    string   `json:"phase,omitempty"`
	H        int      `json:"rows"`
	W        int      `json:"columns"`
	Lex      string   `json:"lexmin,omitempty"`
	Cls      string   `json:"classes,omitempty"`
	Direct   []string `json:"direct,omitempty"`
	Witness  *Witness `json:"witness,omitempty"`
}

type Witness struct {
	RowSet  []int  `json:"row_set"`
	ColSet  []int  `json:"col_set"`
	Demand  int    `json:"demand"`
	ColCap  int    `json:"col_capacity"`
	Other   int    `json:"other_available"`
	Formula string `json:"formula"`
	LHS     int    `json:"lhs"`
	RHS     int    `json:"rhs"`
}

func solve(in Input) Result {
	H := len(in.RowSums)
	W := len(in.ColumnSums)
	N := H * W
	res := Result{H: H, W: W}
	black := make([]bool, N)
	white := make([]bool, N)
	for _, p := range in.LockedBlack {
		black[p[1]*W+p[0]] = true
	}
	for _, p := range in.LockedWhite {
		white[p[1]*W+p[0]] = true
	}
	blackRow := make([]int, H)
	blackCol := make([]int, W)
	whiteRow := make([]int, H)
	whiteCol := make([]int, W)
	for id := 0; id < N; id++ {
		if black[id] {
			blackRow[id/W]++
			blackCol[id%W]++
		}
		if white[id] {
			whiteRow[id/W]++
			whiteCol[id%W]++
		}
	}
	var direct []string
	for y := 0; y < H; y++ {
		if blackRow[y] > in.RowSums[y] {
			direct = append(direct, fmt.Sprintf("row %d: locked black %d > row sum %d", y, blackRow[y], in.RowSums[y]))
		}
		if in.RowSums[y] > W-whiteRow[y] {
			direct = append(direct, fmt.Sprintf("row %d: demand %d > usable %d", y, in.RowSums[y], W-whiteRow[y]))
		}
	}
	for x := 0; x < W; x++ {
		if blackCol[x] > in.ColumnSums[x] {
			direct = append(direct, fmt.Sprintf("column %d: locked black %d > column sum %d", x, blackCol[x], in.ColumnSums[x]))
		}
		if in.ColumnSums[x] > H-whiteCol[x] {
			direct = append(direct, fmt.Sprintf("column %d: demand %d > usable %d", x, in.ColumnSums[x], H-whiteCol[x]))
		}
	}
	sumR, sumC := 0, 0
	for _, v := range in.RowSums {
		sumR += v
	}
	for _, v := range in.ColumnSums {
		sumC += v
	}
	if sumR != sumC {
		direct = append(direct, fmt.Sprintf("sum mismatch: rows %d != columns %d", sumR, sumC))
	}
	if len(direct) > 0 {
		res.Phase = "direct"
		res.Direct = direct
		return res
	}

	remRow := make([]int, H)
	remCol := make([]int, W)
	for y := 0; y < H; y++ {
		remRow[y] = in.RowSums[y] - blackRow[y]
	}
	for x := 0; x < W; x++ {
		remCol[x] = in.ColumnSums[x] - blackCol[x]
	}
	free := make([]bool, N)
	for id := 0; id < N; id++ {
		free[id] = !black[id] && !white[id]
	}

	S := 0
	R0 := 1
	C0 := 1 + H
	T := 1 + H + W
	d := newDinic(T + 1)
	total := 0
	for y := 0; y < H; y++ {
		d.add(S, R0+y, remRow[y])
		total += remRow[y]
	}
	for x := 0; x < W; x++ {
		d.add(C0+x, T, remCol[x])
	}
	cellEdge := make([]int, N)
	for id := range cellEdge {
		cellEdge[id] = -1
	}
	for y := 0; y < H; y++ {
		for x := 0; x < W; x++ {
			id := y*W + x
			if free[id] {
				cellEdge[id] = d.add(R0+y, C0+x, 1)
			}
		}
	}
	flow := d.maxflow(S, T)
	if flow != total {
		res.Phase = "residual"
		// 源可达集
		reach := make([]bool, T+1)
		reach[S] = true
		q := []int{S}
		for len(q) > 0 {
			u := q[0]
			q = q[1:]
			for _, e := range d.g[u] {
				if e.cap > 0 && !reach[e.to] {
					reach[e.to] = true
					q = append(q, e.to)
				}
			}
		}
		var R, C []int
		for y := 0; y < H; y++ {
			if reach[R0+y] {
				R = append(R, y)
			}
		}
		for x := 0; x < W; x++ {
			if reach[C0+x] {
				C = append(C, x)
			}
		}
		inC := make([]bool, W)
		for _, x := range C {
			inC[x] = true
		}
		demand, colcap, other := 0, 0, 0
		for _, y := range R {
			demand += remRow[y]
		}
		for _, x := range C {
			colcap += remCol[x]
		}
		for _, y := range R {
			for x := 0; x < W; x++ {
				if !inC[x] && free[y*W+x] {
					other++
				}
			}
		}
		res.Witness = &Witness{R, C, demand, colcap, other,
			fmt.Sprintf("%d > %d + %d", demand, colcap, other), demand, colcap + other}
		return res
	}

	// 取一解
	A := make([]bool, N)
	for id := range A {
		A[id] = black[id]
	}
	for id := 0; id < N; id++ {
		if free[id] && cellEdge[id] >= 0 {
			u := R0 + id/W
			e := d.g[u][cellEdge[id]]
			if e.cap == 0 {
				A[id] = true
			}
		}
	}

	// P4 字典序最小
	frozen := make([]bool, N)
	visited := make([]int, H+W)
	prevNode := make([]int, H+W)
	prevCell := make([]int, H+W)
	stamp := 0
	for y := 0; y < H; y++ {
		for x := 0; x < W; x++ {
			id := y*W + x
			if !free[id] {
				continue
			}
			if A[id] {
				stamp++
				target := H + x
				visited[y] = stamp
				prevNode[y] = -1
				prevCell[y] = -1
				q := []int{y}
				found := false
				for len(q) > 0 && !found {
					u := q[0]
					q = q[1:]
					if u < H {
						row := u
						for xx := 0; xx < W; xx++ {
							cid := row*W + xx
							if !free[cid] || frozen[cid] || A[cid] {
								continue
							}
							v := H + xx
							if visited[v] == stamp {
								continue
							}
							visited[v] = stamp
							prevNode[v] = u
							prevCell[v] = cid
							if v == target {
								found = true
								break
							}
							q = append(q, v)
						}
					} else {
						col := u - H
						for yy := 0; yy < H; yy++ {
							cid := yy*W + col
							if !free[cid] || frozen[cid] || !A[cid] {
								continue
							}
							v := yy
							if visited[v] == stamp {
								continue
							}
							visited[v] = stamp
							prevNode[v] = u
							prevCell[v] = cid
							q = append(q, v)
						}
					}
				}
				if found {
					v := target
					for v != -1 && prevCell[v] != -1 {
						A[prevCell[v]] = !A[prevCell[v]]
						v = prevNode[v]
					}
					A[id] = false
				}
			}
			frozen[id] = true
		}
	}
	lex := make([]byte, 0, N)
	for id := 0; id < N; id++ {
		if A[id] {
			lex = append(lex, '1')
		} else {
			lex = append(lex, '0')
		}
	}
	res.Feasible = true
	res.Lex = string(lex)

	// 分类：交替图强连通分量（Kosaraju）
	V := H + W
	adj := make([][]int, V)
	radj := make([][]int, V)
	for y := 0; y < H; y++ {
		for x := 0; x < W; x++ {
			id := y*W + x
			if !free[id] {
				continue
			}
			var u, v int
			if !A[id] {
				u, v = y, H+x
			} else {
				u, v = H+x, y
			}
			adj[u] = append(adj[u], v)
			radj[v] = append(radj[v], u)
		}
	}
	order := make([]int, 0, V)
	seen := make([]bool, V)
	var dfs1 func(u int)
	dfs1 = func(u int) {
		seen[u] = true
		for _, v := range adj[u] {
			if !seen[v] {
				dfs1(v)
			}
		}
		order = append(order, u)
	}
	for u := 0; u < V; u++ {
		if !seen[u] {
			dfs1(u)
		}
	}
	comp := make([]int, V)
	for i := range comp {
		comp[i] = -1
	}
	cid := 0
	var dfs2 func(u int)
	dfs2 = func(u int) {
		comp[u] = cid
		for _, v := range radj[u] {
			if comp[v] == -1 {
				dfs2(v)
			}
		}
	}
	for i := len(order) - 1; i >= 0; i-- {
		if comp[order[i]] == -1 {
			dfs2(order[i])
			cid++
		}
	}
	cls := make([]byte, 0, N)
	for y := 0; y < H; y++ {
		for x := 0; x < W; x++ {
			id := y*W + x
			switch {
			case black[id]:
				cls = append(cls, 'b')
			case white[id]:
				cls = append(cls, 'w')
			case comp[y] == comp[H+x]:
				cls = append(cls, 'e')
			case A[id]:
				cls = append(cls, 'b')
			default:
				cls = append(cls, 'w')
			}
		}
	}
	res.Cls = string(cls)
	return res
}

func main() {
	args := os.Args[1:]
	checkPath := ""
	if len(args) >= 2 && args[0] == "--check" {
		checkPath = args[1]
		args = args[2:]
	}
	if len(args) < 1 {
		fmt.Fprintln(os.Stderr, "usage: go run tools/solver.go [--check expected.json] input.json")
		os.Exit(2)
	}
	raw, err := os.ReadFile(args[0])
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	var in Input
	if err := json.Unmarshal(raw, &in); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	res := solve(in)
	out, _ := json.MarshalIndent(res, "", "  ")
	fmt.Println(string(out))
	if checkPath != "" {
		expRaw, err := os.ReadFile(checkPath)
		if err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		var exp Result
		if err := json.Unmarshal(expRaw, &exp); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		if exp.Feasible != res.Feasible || exp.Phase != res.Phase {
			fmt.Fprintf(os.Stderr, "MISMATCH feasibility/phase: got %v/%s want %v/%s\n",
				res.Feasible, res.Phase, exp.Feasible, exp.Phase)
			os.Exit(1)
		}
		if res.Feasible {
			if exp.Lex != "" && exp.Lex != res.Lex {
				fmt.Fprintln(os.Stderr, "MISMATCH lexmin")
				os.Exit(1)
			}
			if exp.Cls != "" && exp.Cls != res.Cls {
				fmt.Fprintln(os.Stderr, "MISMATCH classes")
				os.Exit(1)
			}
		}
		fmt.Fprintln(os.Stderr, "check ok")
	}
}
